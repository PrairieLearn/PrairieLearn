import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';

import { execute, loadSqlEquiv, queryOptionalRow, queryScalar } from '@prairielearn/postgres';
import { generatePrefixCsrfToken } from '@prairielearn/signed-token';
import { IdSchema } from '@prairielearn/zod';

import { makeAssessmentInstance } from '../lib/assessment.js';
import {
  getAssessmentTrpcUrl,
  getInstanceQuestionTrpcUrl,
  getInstanceQuestionUnsavedSubmissionDiscardUrl,
} from '../lib/client/url.js';
import { config } from '../lib/config.js';
import { SubmissionSchema, UnsavedSubmissionSchema, type User } from '../lib/db-types.js';
import * as workspace from '../lib/workspace.js';
import { selectAssessmentByTid } from '../models/assessment.js';
import { generateAndEnrollUsers } from '../models/enrollment.js';
import {
  selectOptionalUnsavedSubmission,
  selectOptionalUnsavedSubmissionMetadata,
  upsertUnsavedSubmission,
} from '../models/unsaved-submission.js';
import * as questionServers from '../question-servers/index.js';
import { createAssessmentTrpcClient } from '../trpc/assessment/client.js';
import { createInstanceQuestionTrpcClient } from '../trpc/instanceQuestion/client.js';

import * as helperClient from './helperClient.js';
import * as helperServer from './helperServer.js';
import { getConfiguredUser, withUser } from './utils/auth.js';
import { withConfig } from './utils/config.js';

const sql = loadSqlEquiv(import.meta.url);
const siteUrl = `http://localhost:${config.serverPort}`;
const courseInstanceId = '1';

describe('Unsaved submission collection', { concurrent: false }, () => {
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

  function capture(uuid: string) {
    return createClient().unsavedSubmissions.upsert.mutate({
      uuid,
      formData: {
        __variant_id: variantId,
        c: 'unfinished',
        repeated: ['one', 'two'],
      },
    });
  }

  function createDiscardCsrfToken(authnUserId = user.id) {
    return generatePrefixCsrfToken(
      {
        url: `/pl/course_instance/${courseInstanceId}/instance_question/${instanceQuestionId}`,
        authn_user_id: authnUserId,
      },
      config.secretKey,
    );
  }

  async function discard(uuid: string, csrfToken?: string) {
    const path = getInstanceQuestionUnsavedSubmissionDiscardUrl({
      courseInstanceId,
      instanceQuestionId,
    });
    return fetch(`${siteUrl}${path}`, {
      method: 'POST',
      body: new URLSearchParams({
        uuid,
        ...(csrfToken ? { __csrf_token: csrfToken } : {}),
      }),
    });
  }

  beforeAll(helperServer.before());
  afterAll(helperServer.after);

  beforeAll(async () => {
    user = await getConfiguredUser();
    [otherUser] = await generateAndEnrollUsers({ count: 1, course_instance_id: courseInstanceId });
    const assessment = await selectAssessmentByTid({
      course_instance_id: courseInstanceId,
      tid: 'hw1-automaticTestSuite',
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
    await execute(sql.delete_unsaved_submission, {
      instance_question_id: instanceQuestionId,
      user_id: user.id,
    });
  });

  test('background requests from a signed-out student leave the login return URL alone', async () => {
    const paths = { courseInstanceId, instanceQuestionId };
    const cookie = 'pl2_disable_auto_authn=1';
    const response = await fetch(
      `${siteUrl}${getInstanceQuestionTrpcUrl(paths)}/unsavedSubmissions.upsert`,
      {
        method: 'POST',
        headers: { Cookie: cookie, 'X-TRPC': 'true' },
        redirect: 'manual',
      },
    );
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({
      error: { json: { data: { code: 'UNAUTHORIZED' } } },
    });
    expect(response.headers.getSetCookie().join(' ')).not.toContain('pl2_pre_auth_url=');

    const beacon = await fetch(
      `${siteUrl}${getInstanceQuestionUnsavedSubmissionDiscardUrl(paths)}`,
      {
        method: 'POST',
        headers: { Cookie: cookie },
        redirect: 'manual',
      },
    );
    expect(beacon.status).toBe(401);
    expect(beacon.headers.getSetCookie().join(' ')).not.toContain('pl2_pre_auth_url=');
  });

  test('requires collection to be enabled and stores unparsed answers with server context', async () => {
    const uuid = randomUUID();
    await withConfig({ features: { 'unsaved-submissions-collection': false } }, async () => {
      const page = await helperClient.fetchCheerio(instanceQuestionUrl);
      expect(page.$('script[src*="unsavedSubmissionsClient"]')).toHaveLength(0);
      await expect(capture(uuid)).rejects.toMatchObject({ data: { code: 'FORBIDDEN' } });
    });
    expect(await selectDraft()).toBeNull();

    await withConfig({ features: { 'unsaved-submissions-collection': true } }, async () => {
      const page = await helperClient.fetchCheerio(instanceQuestionUrl);
      expect(page.$('script[src*="unsavedSubmissionsClient"]')).toHaveLength(1);
      expect(await capture(uuid)).toEqual({ saved: true });
    });
    expect(await selectDraft()).toMatchObject({
      variant_id: variantId,
      user_id: user.id,
      credit: 100,
      raw_submitted_answer: { c: 'unfinished', repeated: ['one', 'two'] },
      uuid,
    });
  });

  test('discards only the current tab’s draft and requires a CSRF token', async () => {
    await withConfig({ features: { 'unsaved-submissions-collection': true } }, async () => {
      const oldUuid = randomUUID();
      const currentUuid = randomUUID();
      await capture(oldUuid);
      await capture(currentUuid);
      expect((await discard(currentUuid)).status).toBe(403);
      expect((await discard(oldUuid, createDiscardCsrfToken())).status).toBe(204);
      expect(await selectDraft()).toMatchObject({ uuid: currentUuid });
      expect((await discard(currentUuid, createDiscardCsrfToken())).status).toBe(204);
      expect(await selectDraft()).toBeNull();
    });
  });

  test('clears an existing draft on a real save even after collection is disabled', async () => {
    const uuid = randomUUID();
    await withConfig({ features: { 'unsaved-submissions-collection': true } }, () => capture(uuid));

    await withConfig({ features: { 'unsaved-submissions-collection': false } }, async () => {
      expect((await discard(uuid, createDiscardCsrfToken())).status).toBe(403);
      expect(await selectDraft()).toMatchObject({ uuid });
      const response = await helperClient.saveOrGrade(instanceQuestionUrl, { c: '5' }, 'save');
      expect(response.status).toBe(200);
      expect(await selectDraft()).toBeNull();
    });
  });

  test('prevents another enrolled user from modifying the draft', async () => {
    const uuid = randomUUID();
    await withConfig(
      { features: { 'unsaved-submissions-collection': true, 'unsaved-submissions-ui': true } },
      async () => {
        await capture(uuid);
        const recoveryInput = await selectRecoveryInput();
        await withUser(otherUser, async () => {
          await expect(
            createClient(otherUser.id).unsavedSubmissions.upsert.mutate({
              uuid: randomUUID(),
              formData: { __variant_id: variantId, c: 'other user' },
            }),
          ).rejects.toMatchObject({ data: { code: 'FORBIDDEN' } });
          expect((await discard(uuid, createDiscardCsrfToken(otherUser.id))).status).toBe(403);
          await expect(
            createClient(otherUser.id).unsavedSubmissions.restore.mutate(recoveryInput),
          ).rejects.toMatchObject({ data: { code: 'FORBIDDEN' } });
          await expect(
            createClient(otherUser.id).unsavedSubmissions.dismiss.mutate(recoveryInput),
          ).rejects.toMatchObject({ data: { code: 'FORBIDDEN' } });
        });
      },
    );
    expect(await selectDraft()).toMatchObject({ uuid, user_id: user.id });
  });

  test('preserves the draft when saving reports a fatal parse issue', async () => {
    await withConfig({ features: { 'unsaved-submissions-collection': true } }, async () => {
      await capture(randomUUID());
      const draft = await selectDraft();
      const questionModule = questionServers.getModule('Freeform');
      const parse = questionModule.parse;
      const parseSpy = vi.spyOn(questionModule, 'parse').mockImplementationOnce(async (...args) => {
        const result = await parse(...args);
        return {
          ...result,
          courseIssues: [Object.assign(new Error('Fatal parse issue'), { fatal: true })],
        };
      });
      try {
        const response = await helperClient.saveOrGrade(instanceQuestionUrl, { c: '5' }, 'save');
        expect(response.status).toBe(200);
        expect(await response.text()).toContain('Error parsing submission');
        expect(await selectDraft()).toEqual(draft);
      } finally {
        parseSpy.mockRestore();
      }
    });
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
    const assessment = await selectAssessmentByTid({
      course_instance_id: courseInstanceId,
      tid: 'hw2-miscProblems',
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

  test('restoring a group draft clears only the acting member’s draft', async () => {
    const groupAssessment = await selectAssessmentByTid({
      course_instance_id: courseInstanceId,
      tid: 'exam14-groupWork',
    });
    await createAssessmentTrpcClient({
      csrfToken: generatePrefixCsrfToken(
        {
          url: getAssessmentTrpcUrl({ courseInstanceId, assessmentId: groupAssessment.id }),
          authn_user_id: user.id,
        },
        config.secretKey,
      ),
      courseInstanceId,
      assessmentId: groupAssessment.id,
      urlBase: siteUrl,
    }).assessmentGroups.addGroup.mutate({
      groupName: 'DraftRecoveryGroup',
      uids: `${user.uid},${otherUser.uid}`,
    });
    const assessmentInstanceId = await makeAssessmentInstance({
      assessment: groupAssessment,
      user_id: user.id,
      authn_user_id: user.id,
      mode: 'Public',
      time_limit_min: null,
      date: new Date(),
      client_fingerprint_id: null,
    });
    const { instance_question_id: groupQuestionId, variant_id: groupVariantId } =
      await openQuestion(assessmentInstanceId, 'addNumbers');
    const mine = {
      instance_question_id: groupQuestionId,
      variant_id: groupVariantId,
      user_id: user.id,
    };
    const theirs = { ...mine, user_id: otherUser.id };
    for (const key of [mine, theirs]) {
      await upsertUnsavedSubmission({
        ...key,
        credit: 100,
        raw_submitted_answer: { c: key === mine ? '23' : '17' },
        uuid: randomUUID(),
      });
    }
    const draft = (await selectOptionalUnsavedSubmissionMetadata(mine))!;
    await withConfig({ features: { 'unsaved-submissions-ui': true } }, async () => {
      await createClient(user.id, groupQuestionId).unsavedSubmissions.restore.mutate({
        variant_id: groupVariantId,
        revision: draft.revision,
      });
    });
    expect(await selectOptionalUnsavedSubmission(mine)).toBeNull();
    expect((await selectOptionalUnsavedSubmission(theirs))!.raw_submitted_answer).toEqual({
      c: '17',
    });
  });

  test('retains work and prevents recovery once the assessment closes', async () => {
    await withConfig(
      { features: { 'unsaved-submissions-collection': true, 'unsaved-submissions-ui': true } },
      async () => {
        const uuid = randomUUID();
        await capture(uuid);
        const recoveryInput = await selectRecoveryInput();
        await execute(sql.close_assessment_instance, { instance_question_id: instanceQuestionId });
        await expect(
          createClient().unsavedSubmissions.restore.mutate(recoveryInput),
        ).rejects.toMatchObject({ data: { code: 'FORBIDDEN' } });
        await expect(
          createClient().unsavedSubmissions.dismiss.mutate(recoveryInput),
        ).rejects.toMatchObject({ data: { code: 'FORBIDDEN' } });
        expect((await discard(uuid, createDiscardCsrfToken())).status).toBe(204);
        expect(await selectDraft()).toMatchObject({ uuid });
      },
    );
  });
});
