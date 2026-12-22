import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';

import { execute, loadSqlEquiv, queryOptionalRow } from '@prairielearn/postgres';
import { generatePrefixCsrfToken } from '@prairielearn/signed-token';

import { makeAssessmentInstance } from '../lib/assessment.js';
import { dangerousFullSystemAuthz } from '../lib/authz-data-lib.js';
import {
  getInstanceQuestionTrpcUrl,
  getInstanceQuestionUnsavedSubmissionDiscardUrl,
} from '../lib/client/url.js';
import { config } from '../lib/config.js';
import { UnsavedSubmissionSchema, type User } from '../lib/db-types.js';
import { features } from '../lib/features/index.js';
import { createGroup } from '../lib/groups.js';
import { selectAssessmentByTid } from '../models/assessment.js';
import { selectCourseInstanceById } from '../models/course-instances.js';
import { generateAndEnrollUsers } from '../models/enrollment.js';
import * as questionServers from '../question-servers/index.js';
import { createInstanceQuestionTrpcClient } from '../trpc/instanceQuestion/client.js';

import * as helperClient from './helperClient.js';
import * as helperServer from './helperServer.js';
import { withUser } from './utils/auth.js';

const sql = loadSqlEquiv(import.meta.url);
const siteUrl = `http://localhost:${config.serverPort}`;
const courseInstanceId = '1';

describe('Unsaved submission collection', { concurrent: false }, () => {
  let student: User;
  let teammate: User;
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

  beforeAll(helperServer.before());
  afterAll(helperServer.after);

  beforeAll(async () => {
    const assessment = await selectAssessmentByTid({
      course_instance_id: courseInstanceId,
      tid: 'exam14-groupWork',
    });
    [student, teammate] = await generateAndEnrollUsers({
      count: 2,
      course_instance_id: courseInstanceId,
    });
    await createGroup({
      course_instance: await selectCourseInstanceById(courseInstanceId),
      assessment,
      group_name: null,
      uids: [student.uid, teammate.uid],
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
    await capture(teammate, '15');

    await features.disable('unsaved-submissions-collection');
    await expect(capture(student, '13')).rejects.toMatchObject({ data: { code: 'FORBIDDEN' } });
    expect(await selectDraft(student)).toMatchObject({ raw_submitted_answer: { c: '12' } });

    const response = await withUser(student, () =>
      helperClient.saveOrGrade(questionUrl.href, { c: '13' }, 'save'),
    );
    expect(response.status).toBe(200);
    expect(await selectDraft(student)).toBeNull();
    expect(await selectDraft(teammate)).toMatchObject({ raw_submitted_answer: { c: '15' } });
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
});
