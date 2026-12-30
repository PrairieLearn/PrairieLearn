import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';

import { execute, loadSqlEquiv, queryOptionalRow, queryScalar } from '@prairielearn/postgres';
import { generatePrefixCsrfToken } from '@prairielearn/signed-token';
import { IdSchema } from '@prairielearn/zod';

import { makeAssessmentInstance } from '../lib/assessment.js';
import { dangerousFullSystemAuthz } from '../lib/authz-data-lib.js';
import {
  getInstanceQuestionTrpcUrl,
  getInstanceQuestionUnsavedSubmissionDiscardUrl,
} from '../lib/client/url.js';
import { config } from '../lib/config.js';
import { SubmissionSchema, UnsavedSubmissionSchema, type User } from '../lib/db-types.js';
import { features } from '../lib/features/index.js';
import { createGroup } from '../lib/groups.js';
import * as workspace from '../lib/workspace.js';
import { selectAssessmentByShortName } from '../models/assessment.js';
import { selectCourseInstanceById } from '../models/course-instances.js';
import { generateAndEnrollUsers } from '../models/enrollment.js';
import {
  selectOptionalUnsavedSubmission,
  selectOptionalUnsavedSubmissionMetadata,
  upsertUnsavedSubmission,
} from '../models/unsaved-submission.js';
import * as questionServers from '../question-servers/index.js';
import { createInstanceQuestionTrpcClient } from '../trpc/instanceQuestion/client.js';

import * as helperClient from './helperClient.js';
import * as helperServer from './helperServer.js';
import { getConfiguredUser, withUser } from './utils/auth.js';
import { withConfig } from './utils/config.js';

const sql = loadSqlEquiv(import.meta.url);
const siteUrl = `http://localhost:${config.serverPort}`;
const courseInstanceId = '1';

beforeAll(helperServer.before());
afterAll(helperServer.after);

describe('Unsaved submissions on a group assessment', { concurrent: false }, () => {
  let student: User;
  let otherGroupMember: User;
  let instanceQuestionId: string;
  let questionUrl: URL;
  let variantId: string;
  let trpcUrl: string;
  let discardUrl: string;

  function csrfToken(user: User) {
    return generatePrefixCsrfToken(
      { url: questionUrl.pathname, authn_user_id: user.id },
      config.secretKey,
    );
  }

  function capture(user: User, answer: string, uuid = randomUUID()) {
    const client = createInstanceQuestionTrpcClient({ csrfToken: csrfToken(user), url: trpcUrl });
    return withUser(user, () =>
      client.unsavedSubmissions.upsert.mutate({
        uuid,
        formData: { __variant_id: variantId, c: answer },
      }),
    );
  }

  function selectDraft(user: User) {
    return queryOptionalRow(
      sql.select_unsaved_submission,
      { instance_question_id: instanceQuestionId, user_id: user.id },
      UnsavedSubmissionSchema,
    );
  }

  afterAll(() => features.delete('unsaved-submissions-collection'));

  beforeAll(async () => {
    const assessment = await selectAssessmentByShortName({
      course_instance_id: courseInstanceId,
      short_name: 'exam14-groupWork',
    });
    [student, otherGroupMember] = await generateAndEnrollUsers({
      count: 2,
      course_instance_id: courseInstanceId,
    });
    await createGroup({
      course_instance: await selectCourseInstanceById(courseInstanceId),
      assessment,
      group_name: null,
      uids: [student.uid, otherGroupMember.uid],
      authn_user_id: student.id,
      authzData: dangerousFullSystemAuthz(),
    });
    const instanceId = await makeAssessmentInstance({
      assessment,
      user_id: student.id,
      authn_user_id: student.id,
      mode: 'Public',
      time_limit_min: null,
      date: new Date(),
      client_fingerprint_id: null,
    });
    await withUser(student, async () => {
      const overview = await helperClient.fetchCheerio(
        `${siteUrl}/pl/course_instance/${courseInstanceId}/assessment_instance/${instanceId}/`,
      );
      questionUrl = new URL(
        overview.$('a[href*="/instance_question/"]').first().attr('href')!,
        siteUrl,
      );
      const question = await helperClient.fetchCheerio(questionUrl.href);
      variantId = question.$('input[name="__variant_id"]').val() as string;
    });
    instanceQuestionId = String(helperClient.parseInstanceQuestionId(questionUrl.href));
    trpcUrl = siteUrl + getInstanceQuestionTrpcUrl({ courseInstanceId, instanceQuestionId });
    discardUrl =
      siteUrl +
      getInstanceQuestionUnsavedSubmissionDiscardUrl({ courseInstanceId, instanceQuestionId });
  });

  beforeEach(async () => {
    await features.enable('unsaved-submissions-collection');
    await execute(sql.delete_unsaved_submissions, { instance_question_id: instanceQuestionId });
  });

  test('signed-out capture and discard requests leave the login return URL alone', async () => {
    const headers = { Cookie: 'pl2_disable_auto_authn=1' };
    for (const [url, requestHeaders] of [
      [`${trpcUrl}/unsavedSubmissions.upsert`, { ...headers, 'X-TRPC': 'true' }],
      [discardUrl, headers],
    ] as const) {
      const response = await fetch(url, {
        method: 'POST',
        headers: requestHeaders,
        redirect: 'manual',
      });
      expect(response.status).toBe(401);
      expect(response.headers.getSetCookie().join(' ')).not.toContain('pl2_pre_auth_url=');
    }
  });

  test('leaving an older tab preserves the raw answer captured by the latest tab', async () => {
    const oldTab = randomUUID();
    const latestTab = randomUUID();
    await capture(student, '12', oldTab);
    await capture(student, '1.2e', latestTab);

    const response = await withUser(student, () =>
      fetch(discardUrl, {
        method: 'POST',
        body: new URLSearchParams({ uuid: oldTab, __csrf_token: csrfToken(student) }),
      }),
    );
    expect(response.status).toBe(204);
    expect(await selectDraft(student)).toMatchObject({
      uuid: latestTab,
      variant_id: variantId,
      credit: 100,
      raw_submitted_answer: { c: '1.2e' },
    });
  });

  test('saving clears only the submitting student’s draft even after collection is disabled', async () => {
    await capture(student, '12');
    await capture(otherGroupMember, '15');

    await features.disable('unsaved-submissions-collection');
    await expect(capture(student, '13')).rejects.toMatchObject({ data: { code: 'FORBIDDEN' } });
    expect(await selectDraft(student)).toMatchObject({ raw_submitted_answer: { c: '12' } });

    const response = await withUser(student, () =>
      helperClient.saveOrGrade(questionUrl.href, { c: '13' }, 'save'),
    );
    expect(response.status).toBe(200);
    expect(await selectDraft(student)).toBeNull();
    expect(await selectDraft(otherGroupMember)).toMatchObject({
      raw_submitted_answer: { c: '15' },
    });
  });

  test('preserves the draft when a save records a fatal parse issue', async () => {
    await capture(student, 'unfinished');
    const questionModule = questionServers.getModule('Freeform');
    const parse = questionModule.parse;
    using _parse = vi.spyOn(questionModule, 'parse').mockImplementationOnce(async (...args) => ({
      ...(await parse(...args)),
      courseIssues: [Object.assign(new Error('Fatal parse issue'), { fatal: true })],
    }));

    const response = await withUser(student, () =>
      helperClient.saveOrGrade(questionUrl.href, { c: '5' }, 'save'),
    );
    expect(await response.text()).toContain('Error parsing submission');
    expect(await selectDraft(student)).toMatchObject({ raw_submitted_answer: { c: 'unfinished' } });
  });

  test('restoring a group draft clears only the acting member’s draft', async () => {
    await capture(student, '23');
    await capture(otherGroupMember, '17');
    const draft = (await selectOptionalUnsavedSubmissionMetadata({
      instance_question_id: instanceQuestionId,
      variant_id: variantId,
      user_id: student.id,
    }))!;
    await withConfig({ features: { 'unsaved-submissions-ui': true } }, () =>
      withUser(student, () => {
        const client = createInstanceQuestionTrpcClient({
          csrfToken: csrfToken(student),
          url: trpcUrl,
        });
        return client.unsavedSubmissions.restore.mutate({
          variant_id: variantId,
          revision: draft.revision,
        });
      }),
    );
    expect(await selectDraft(student)).toBeNull();
    expect(await selectDraft(otherGroupMember)).toMatchObject({
      raw_submitted_answer: { c: '17' },
    });
  });
});

describe('Student recovery of unsaved submissions', { concurrent: false }, () => {
  let user: User;
  let otherUser: User;
  let instanceQuestionId: string;
  let instanceQuestionUrl: string;
  let variantId: string;

  function createClient(authnUserId = user.id, scopedInstanceQuestionId = instanceQuestionId) {
    const url = getInstanceQuestionTrpcUrl({
      courseInstanceId,
      instanceQuestionId: scopedInstanceQuestionId,
    });
    return createInstanceQuestionTrpcClient({
      csrfToken: generatePrefixCsrfToken(
        {
          url,
          authn_user_id: authnUserId,
        },
        config.secretKey,
      ),
      url: `${siteUrl}${url}`,
    });
  }

  async function openQuestion(assessmentInstanceId: string, qid: string) {
    const id = await queryScalar(
      sql.select_instance_question,
      { assessment_instance_id: assessmentInstanceId, qid },
      IdSchema,
    );
    const page = await helperClient.fetchCheerio(
      `${siteUrl}/pl/course_instance/${courseInstanceId}/instance_question/${id}`,
    );
    return {
      instance_question_id: id,
      variant_id: page.$('input[name="__variant_id"]').val() as string,
    };
  }

  function latestSubmission(id = variantId) {
    return queryOptionalRow(sql.select_latest_submission, { variant_id: id }, SubmissionSchema);
  }

  function seedRecoverableDraft(answer = '17') {
    return upsertUnsavedSubmission({
      variant_id: variantId,
      instance_question_id: instanceQuestionId,
      user_id: user.id,
      credit: 25,
      raw_submitted_answer: { c: answer },
      uuid: randomUUID(),
    });
  }

  async function selectRecoveryInput() {
    const draft = await selectOptionalUnsavedSubmissionMetadata({
      instance_question_id: instanceQuestionId,
      user_id: user.id,
      variant_id: variantId,
    });
    return { variant_id: variantId, revision: draft!.revision };
  }

  function selectDraft() {
    return queryOptionalRow(
      sql.select_unsaved_submission,
      { instance_question_id: instanceQuestionId, user_id: user.id },
      UnsavedSubmissionSchema,
    );
  }

  beforeAll(async () => {
    user = await getConfiguredUser();
    [otherUser] = await generateAndEnrollUsers({ count: 1, course_instance_id: courseInstanceId });
    const assessment = await selectAssessmentByShortName({
      course_instance_id: courseInstanceId,
      short_name: 'hw1-automaticTestSuite',
    });
    const overview = await helperClient.fetchCheerio(
      `${siteUrl}/pl/course_instance/${courseInstanceId}/assessment/${assessment.id}/`,
    );
    instanceQuestionUrl = new URL(
      overview.$('a[href*="/instance_question/"]').first().attr('href')!,
      siteUrl,
    ).href;
    instanceQuestionId = String(helperClient.parseInstanceQuestionId(instanceQuestionUrl));
    const question = await helperClient.fetchCheerio(instanceQuestionUrl);
    variantId = question.$('input[name="__variant_id"]').val() as string;
  });

  beforeEach(async () => {
    await execute(sql.delete_unsaved_submissions, { instance_question_id: instanceQuestionId });
  });

  test('prevents another enrolled user from restoring or dismissing the draft', async () => {
    await seedRecoverableDraft();
    const input = await selectRecoveryInput();
    await withConfig({ features: { 'unsaved-submissions-ui': true } }, () =>
      withUser(otherUser, async () => {
        const client = createClient(otherUser.id);
        await expect(client.unsavedSubmissions.restore.mutate(input)).rejects.toMatchObject({
          data: { code: 'FORBIDDEN' },
        });
        await expect(client.unsavedSubmissions.dismiss.mutate(input)).rejects.toMatchObject({
          data: { code: 'FORBIDDEN' },
        });
      }),
    );
    expect(await selectDraft()).toMatchObject({ raw_submitted_answer: { c: '17' } });
  });

  test('gates recovery separately and restores through normal saving with current credit', async () => {
    await seedRecoverableDraft();
    const recoveryInput = await selectRecoveryInput();
    await withConfig(
      { features: { 'unsaved-submissions-collection': true, 'unsaved-submissions-ui': false } },
      async () => {
        const page = await helperClient.fetchCheerio(instanceQuestionUrl);
        expect(page.$('#unsaved-submission-recovery')).toHaveLength(0);
        await expect(
          createClient().unsavedSubmissions.restore.mutate(recoveryInput),
        ).rejects.toMatchObject({ data: { code: 'FORBIDDEN' } });
        await expect(
          createClient().unsavedSubmissions.dismiss.mutate(recoveryInput),
        ).rejects.toMatchObject({ data: { code: 'FORBIDDEN' } });
        expect(await selectDraft()).not.toBeNull();
      },
    );

    await withConfig(
      { features: { 'unsaved-submissions-collection': false, 'unsaved-submissions-ui': true } },
      async () => {
        const page = await helperClient.fetchCheerio(instanceQuestionUrl);
        expect(page.$('#unsaved-submission-recovery')).toHaveLength(1);
        await createClient().unsavedSubmissions.restore.mutate(recoveryInput);
      },
    );

    expect(await selectDraft()).toBeNull();
    expect(await latestSubmission()).toMatchObject({
      variant_id: variantId,
      auth_user_id: user.id,
      credit: 100,
      raw_submitted_answer: { c: '17' },
      submitted_answer: { c: 17 },
      graded_at: null,
      grading_requested_at: null,
    });
  });

  test('restores an incomplete answer so the student can finish editing it', async () => {
    await seedRecoverableDraft('1e');
    const input = await selectRecoveryInput();
    await withConfig({ features: { 'unsaved-submissions-ui': true } }, async () => {
      await createClient().unsavedSubmissions.restore.mutate(input);
    });
    expect(await latestSubmission()).toMatchObject({
      raw_submitted_answer: { c: '1e' },
      gradable: false,
    });
    expect(await selectDraft()).toBeNull();
  });

  test('failed recovery leaves the previous submission and draft intact', async () => {
    await helperClient.saveOrGrade(instanceQuestionUrl, { c: '5' }, 'save');
    const previous = await latestSubmission();
    await seedRecoverableDraft();
    const input = await selectRecoveryInput();
    const draft = await selectDraft();
    const questionModule = questionServers.getModule('Freeform');
    const originalParse = questionModule.parse;
    await withConfig({ features: { 'unsaved-submissions-ui': true } }, async () => {
      const parse = vi.spyOn(questionModule, 'parse').mockImplementationOnce(async (...args) => {
        const result = await originalParse(...args);
        result.courseIssues.push(
          Object.assign(new Error('Fatal recovery parsing issue'), { fatal: true }),
        );
        return result;
      });
      try {
        await expect(createClient().unsavedSubmissions.restore.mutate(input)).rejects.toMatchObject(
          {
            data: { code: 'BAD_REQUEST' },
          },
        );
      } finally {
        parse.mockRestore();
      }
      expect(await selectDraft()).toEqual(draft);
      expect(await latestSubmission()).toEqual(previous);
    });
  });

  test('keeps the draft when Restore cannot read workspace files', async () => {
    const assessment = await selectAssessmentByShortName({
      course_instance_id: courseInstanceId,
      short_name: 'hw2-miscProblems',
    });
    const instanceId = await makeAssessmentInstance({
      assessment,
      user_id: user.id,
      authn_user_id: user.id,
      mode: 'Public',
      time_limit_min: null,
      date: new Date(),
      client_fingerprint_id: null,
    });
    const question = await openQuestion(instanceId, 'workspace');
    const key = { ...question, user_id: user.id };
    await upsertUnsavedSubmission({
      ...key,
      uuid: randomUUID(),
      credit: 100,
      raw_submitted_answer: { notes: 'unfinished' },
    });
    const draft = (await selectOptionalUnsavedSubmission(key))!;
    const files = vi
      .spyOn(workspace, 'getGradedFiles')
      .mockRejectedValueOnce(new workspace.SubmissionFormatError('Workspace is still launching'));
    try {
      await withConfig({ features: { 'unsaved-submissions-ui': true } }, async () => {
        await expect(
          createClient(user.id, question.instance_question_id).unsavedSubmissions.restore.mutate({
            variant_id: question.variant_id,
            revision: draft.revision,
          }),
        ).rejects.toMatchObject({ message: expect.stringContaining('workspace files') });
      });
    } finally {
      files.mockRestore();
    }
    expect(await selectOptionalUnsavedSubmission(key)).toEqual(draft);
    expect(await latestSubmission(question.variant_id)).toBeNull();
  });

  test('keeps newer work if the draft changes while the old answer is being parsed', async () => {
    await seedRecoverableDraft();
    const input = await selectRecoveryInput();
    const previous = await latestSubmission();
    const questionModule = questionServers.getModule('Freeform');
    const originalParse = questionModule.parse;
    await withConfig({ features: { 'unsaved-submissions-ui': true } }, async () => {
      const parse = vi.spyOn(questionModule, 'parse').mockImplementationOnce(async (...args) => {
        await seedRecoverableDraft('23');
        return originalParse(...args);
      });
      try {
        await expect(createClient().unsavedSubmissions.restore.mutate(input)).rejects.toMatchObject(
          {
            data: { code: 'CONFLICT' },
          },
        );
      } finally {
        parse.mockRestore();
      }
      await expect(createClient().unsavedSubmissions.dismiss.mutate(input)).rejects.toMatchObject({
        data: { code: 'CONFLICT' },
      });
      expect((await selectDraft())!.raw_submitted_answer).toEqual({ c: '23' });
      expect(await latestSubmission()).toEqual(previous);
    });
  });

  test('prevents recovery once the assessment closes', async () => {
    await seedRecoverableDraft();
    const input = await selectRecoveryInput();
    const key = { instance_question_id: instanceQuestionId };
    await execute(sql.set_assessment_instance_open, { ...key, open: false });
    try {
      await withConfig({ features: { 'unsaved-submissions-ui': true } }, async () => {
        const client = createClient();
        await expect(client.unsavedSubmissions.restore.mutate(input)).rejects.toMatchObject({
          data: { code: 'FORBIDDEN' },
        });
        await expect(client.unsavedSubmissions.dismiss.mutate(input)).rejects.toMatchObject({
          data: { code: 'FORBIDDEN' },
        });
      });
      expect(await selectDraft()).toMatchObject({ raw_submitted_answer: { c: '17' } });
    } finally {
      await execute(sql.set_assessment_instance_open, { ...key, open: true });
    }
  });
});
