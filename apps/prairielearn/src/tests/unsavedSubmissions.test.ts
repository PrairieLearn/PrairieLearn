import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';

import { execute, loadSqlEquiv, queryOptionalRow } from '@prairielearn/postgres';
import { generatePrefixCsrfToken } from '@prairielearn/signed-token';

import {
  getInstanceQuestionTrpcUrl,
  getInstanceQuestionUnsavedSubmissionDiscardUrl,
} from '../lib/client/url.js';
import { config } from '../lib/config.js';
import { UnsavedSubmissionSchema, type User } from '../lib/db-types.js';
import { selectAssessmentByTid } from '../models/assessment.js';
import { generateAndEnrollUsers } from '../models/enrollment.js';
import * as questionServers from '../question-servers/index.js';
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

  function createClient(authnUserId = user.id) {
    const url = getInstanceQuestionTrpcUrl({ courseInstanceId, instanceQuestionId });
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

  test('prevents another enrolled user from writing or discarding the draft', async () => {
    const uuid = randomUUID();
    await withConfig({ features: { 'unsaved-submissions-collection': true } }, async () => {
      await capture(uuid);
      await withUser(otherUser, async () => {
        await expect(
          createClient(otherUser.id).unsavedSubmissions.upsert.mutate({
            uuid: randomUUID(),
            formData: { __variant_id: variantId, c: 'other user' },
          }),
        ).rejects.toMatchObject({ data: { code: 'FORBIDDEN' } });
        expect((await discard(uuid, createDiscardCsrfToken(otherUser.id))).status).toBe(403);
      });
    });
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

  test('retains work when navigation happens after the assessment closes', async () => {
    await withConfig({ features: { 'unsaved-submissions-collection': true } }, async () => {
      const uuid = randomUUID();
      await capture(uuid);
      await execute(sql.close_assessment_instance, { instance_question_id: instanceQuestionId });
      expect((await discard(uuid, createDiscardCsrfToken())).status).toBe(204);
      expect(await selectDraft()).toMatchObject({ uuid });
    });
  });
});
