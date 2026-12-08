import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import { type IncomingMessage, request } from 'node:http';
import { join } from 'node:path';

import { createTRPCClient, httpLink } from '@trpc/client';
import JSZip from 'jszip';
import superjson from 'superjson';
import * as tmp from 'tmp-promise';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { z } from 'zod';

import {
  execute,
  loadSqlEquiv,
  queryOptionalRow,
  queryRow,
  queryScalar,
  runInTransactionAsync,
} from '@prairielearn/postgres';
import { generatePrefixCsrfToken, generateSignedToken } from '@prairielearn/signed-token';
import { IdSchema } from '@prairielearn/zod';

import { makeAssessmentInstance, selectAssessmentInstanceLog } from '../lib/assessment.js';
import {
  EXAM_GRACE_FINALIZATION_DELAY_MS,
  EXAM_GRACE_SERVER_DURATION_MS,
} from '../lib/client/exam-grace.js';
import { getAssessmentInstanceTrpcUrl } from '../lib/client/url.js';
import { config } from '../lib/config.js';
import { SubmissionSchema, type User, VariantSchema } from '../lib/db-types.js';
import { resolveExamGraceDeadline } from '../lib/exam-grace-context.js';
import { features } from '../lib/features/index.js';
import { saveSubmission } from '../lib/grading.js';
import * as workspace from '../lib/workspace.js';
import { selectOptionalAssessmentInstanceGraceSave } from '../models/assessment-instance-grace-save.js';
import { selectAssessmentInstanceById } from '../models/assessment-instance.js';
import { selectAssessmentByTid } from '../models/assessment.js';
import { selectCourseById } from '../models/course.js';
import { generateAndEnrollUsers } from '../models/enrollment.js';
import { selectQuestionByQid } from '../models/question.js';
import type { AssessmentInstanceRouter } from '../trpc/assessmentInstance/trpc.js';

import * as helperClient from './helperClient.js';
import { runInTransactionAndRollback } from './helperDb.js';
import { exam1AutomaticTestSuite, withPTReservation } from './helperExam.js';
import * as helperServer from './helperServer.js';
import { getConfiguredUser, withUser } from './utils/auth.js';
import { withConfig } from './utils/config.js';

const sql = loadSqlEquiv(import.meta.url);
const siteUrl = `http://localhost:${config.serverPort}`;
const courseInstanceId = '1';
const start = new Date('2026-04-05T00:00:00Z');
const deadline = new Date(start.getTime() + 60_000);
const at = (offset: number) => new Date(deadline.getTime() + offset);

function cookie(date: Date, mode: 'Public' | 'Exam', password?: string) {
  const passwordCookie =
    password === undefined
      ? ''
      : `; pl2_assessmentpw=${generateSignedToken({ password }, config.secretKey)}`;
  return `pl_test_date=${date.toISOString()}; pl_test_mode=${mode}${passwordCookie}`;
}

async function createFixture(
  user: User,
  { prairieTest = false, workspace = false }: { prairieTest?: boolean; workspace?: boolean } = {},
) {
  const assessment = await selectAssessmentByTid({
    course_instance_id: courseInstanceId,
    tid: prairieTest
      ? 'exam1-automaticTestSuite'
      : workspace
        ? 'exam23-printing'
        : 'exam21-afterCompleteTimeLimit',
  });
  const mode: 'Exam' | 'Public' = prairieTest ? 'Exam' : 'Public';
  const assessmentInstanceId = await makeAssessmentInstance({
    assessment,
    user_id: user.id,
    authn_user_id: user.id,
    mode,
    time_limit_min: prairieTest ? null : 1,
    date: start,
    client_fingerprint_id: null,
  });
  const instanceQuestionId = await queryScalar(
    sql.select_instance_question,
    { assessment_instance_id: assessmentInstanceId, qid: workspace ? 'workspace' : 'addNumbers' },
    IdSchema,
  );
  const questionUrl = `${siteUrl}/pl/course_instance/${courseInstanceId}/instance_question/${instanceQuestionId}/`;
  const page = await helperClient.fetchCheerio(questionUrl, {
    headers: { cookie: cookie(start, mode) },
  });
  expect(page.status).toBe(200);
  return {
    user,
    mode,
    assessmentInstanceId,
    questionUrl,
    variantId: helperClient.extractAndSaveVariantId({}, page.$, '.question-form'),
    questionCsrfToken: helperClient.getCSRFToken(page.$),
  };
}

type Fixture = Awaited<ReturnType<typeof createFixture>>;

function client(
  fixture: Fixture,
  date: Date,
  mode = fixture.mode,
  user = fixture.user,
  password?: string,
  requestedUid?: string,
) {
  const url = getAssessmentInstanceTrpcUrl({
    courseInstanceId,
    assessmentInstanceId: fixture.assessmentInstanceId,
  });
  return createTRPCClient<AssessmentInstanceRouter>({
    links: [
      httpLink({
        url: `${siteUrl}${url}`,
        transformer: superjson,
        headers: {
          'X-TRPC': 'true',
          'X-CSRF-Token': generatePrefixCsrfToken(
            { url, authn_user_id: user.id },
            config.secretKey,
          ),
          Cookie: `${cookie(date, mode, password)}${requestedUid ? `; pl2_requested_uid=${requestedUid}` : ''}`,
        },
      }),
    ],
  }).examGrace;
}

async function withExam(
  callback: (fixture: Fixture) => Promise<void>,
  options: { workspace?: boolean } = {},
) {
  const [user] = await generateAndEnrollUsers({ count: 1, course_instance_id: courseInstanceId });
  await withConfig({ features: { 'exam-grace-period': true } }, () =>
    withUser(user, async () => callback(await createFixture(user, options))),
  );
}

function latestSubmission(fixture: Fixture) {
  return queryRow(
    sql.select_latest_submission,
    { variant_id: fixture.variantId },
    SubmissionSchema,
  );
}

function finishViaForm(fixture: Fixture, date: Date, action: 'finish' | 'timeLimitFinish') {
  const path = `/pl/course_instance/${courseInstanceId}/assessment_instance/${fixture.assessmentInstanceId}`;
  return fetch(`${siteUrl}${path}`, {
    method: 'POST',
    redirect: 'manual',
    headers: { Cookie: cookie(date, fixture.mode) },
    body: new URLSearchParams({
      __action: action,
      __csrf_token: generatePrefixCsrfToken(
        { url: path, authn_user_id: fixture.user.id },
        config.secretKey,
      ),
    }),
  });
}

async function delayMutation(
  fixture: Fixture,
  procedure: 'beginSave' | 'save',
  input: unknown,
  date: Date,
) {
  const path = `${getAssessmentInstanceTrpcUrl({ courseInstanceId, assessmentInstanceId: fixture.assessmentInstanceId })}/examGrace.${procedure}`;
  const body = JSON.stringify({ json: input });
  const pending = request(`${siteUrl}${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(body),
      'X-TRPC': 'true',
      'X-CSRF-Token': generatePrefixCsrfToken(
        { url: path, authn_user_id: fixture.user.id },
        config.secretKey,
      ),
      Cookie: cookie(date, fixture.mode),
      Expect: '100-continue',
    },
  });
  const response = new Promise<IncomingMessage>((resolve, reject) => {
    pending.once('response', resolve);
    pending.once('error', reject);
  });
  const result = response.then(async (res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of res) chunks.push(Buffer.from(chunk));
    return {
      status: res.statusCode,
      body: JSON.parse(Buffer.concat(chunks).toString()) as unknown,
    };
  });
  pending.flushHeaders();
  await once(pending, 'continue');
  pending.write(body.slice(0, -1));
  return { release: () => pending.end(body.slice(-1)), result };
}

describe('Exam grace server', { concurrent: false }, () => {
  beforeAll(helperServer.before());
  afterAll(helperServer.after);

  test('requires the flag and binds the capability to its authenticated owner', async () => {
    await withExam(async (fixture) => {
      await withConfig({ features: { 'exam-grace-period': false } }, async () => {
        await expect(client(fixture, start).context.query()).rejects.toMatchObject({
          data: { code: 'FORBIDDEN' },
        });
      });
      const { token } = await client(fixture, start).context.query();
      await expect(
        client(fixture, at(1_000)).status.query({ token: `${token}x` }),
      ).rejects.toMatchObject({ data: { code: 'FORBIDDEN' } });
      const [otherUser] = await generateAndEnrollUsers({
        count: 1,
        course_instance_id: courseInstanceId,
      });
      await withUser(otherUser, async () => {
        await expect(
          client(fixture, at(1_000), 'Public', otherUser).status.query({ token }),
        ).rejects.toMatchObject({ data: { code: 'FORBIDDEN' } });
      });
      await execute(sql.set_assessment_instance_dates, {
        assessment_instance_id: fixture.assessmentInstanceId,
        date: start,
        date_limit: null,
      });
      const untimed = client(fixture, at(1_000));
      expect(await untimed.status.query()).toEqual({ phase: 'untimed' });
      await expect(untimed.context.query()).rejects.toMatchObject({ data: { code: 'FORBIDDEN' } });
      await expect(
        untimed.beginSave.mutate({ token, variantId: fixture.variantId }),
      ).rejects.toMatchObject({
        data: { code: 'FORBIDDEN' },
      });
      await withUser(otherUser, async () => {
        await expect(
          client(fixture, at(1_000), 'Public', otherUser).status.query(),
        ).rejects.toMatchObject({ data: { code: 'FORBIDDEN' } });
      });
    });
  });

  test('uses the student feature grant when an instructor acts as that student', async () => {
    const instructor = await getConfiguredUser();
    await withExam(async (fixture) => {
      await withConfig({ features: { 'exam-grace-period': false } }, () =>
        withUser(instructor, async () => {
          const impersonating = (date: Date) =>
            client(fixture, date, fixture.mode, instructor, undefined, fixture.user.uid);
          await features.enable('exam-grace-period', { user_id: instructor.id });
          try {
            await expect(impersonating(start).context.query()).rejects.toMatchObject({
              data: { code: 'FORBIDDEN' },
            });
          } finally {
            await features.delete('exam-grace-period', { user_id: instructor.id });
          }

          await features.enable('exam-grace-period', { user_id: fixture.user.id });
          try {
            const { token, canSave } = await impersonating(start).context.query();
            expect(canSave).toBe(true);
            await expect(
              impersonating(at(1_000)).beginSave.mutate({ token, variantId: fixture.variantId }),
            ).resolves.toHaveProperty('id');
          } finally {
            await features.delete('exam-grace-period', { user_id: fixture.user.id });
          }
        }),
      );
    });
  });

  test('enforces workspace plan grants at admission and on an already admitted save', async () => {
    await withExam(
      async (fixture) => {
        const { token } = await client(fixture, start).context.query();
        const grace = client(fixture, at(1_000));
        const input = { token, variantId: fixture.variantId };
        const { id: saveId } = await grace.beginSave.mutate(input);
        await withConfig(
          {
            isEnterprise: true,
            features: { 'exam-grace-period': true, 'enforce-plan-grants-for-questions': true },
          },
          async () => {
            const forbidden = {
              data: { code: 'FORBIDDEN' },
              message: 'Access denied (plan grants missing)',
            };
            await expect(grace.beginSave.mutate(input)).rejects.toMatchObject(forbidden);
            await expect(
              grace.save.mutate({ token, saveId, formData: { __variant_id: fixture.variantId } }),
            ).rejects.toMatchObject(forbidden);
          },
        );
      },
      { workspace: true },
    );
  });

  test('rechecks the current assessment password when admitting and completing grace saves', async () => {
    await withExam(async (fixture) => {
      const withPassword = (password: string, date = start) =>
        client(fixture, date, fixture.mode, fixture.user, password);
      const setPassword = (password: string | null) =>
        execute(sql.set_assessment_password, {
          assessment_instance_id: fixture.assessmentInstanceId,
          password,
        });
      try {
        await setPassword('original-password');
        await expect(client(fixture, start).context.query()).rejects.toMatchObject({
          data: { code: 'FORBIDDEN' },
        });
        const { token } = await withPassword('original-password').context.query();

        await setPassword('updated-password');
        const blockedPage = await fetch(fixture.questionUrl, {
          redirect: 'manual',
          headers: { Cookie: cookie(start, fixture.mode, 'original-password') },
        });
        expect(blockedPage.status).toBe(302);
        expect(blockedPage.headers.get('location')).toBe('/pl/password');
        const admission = { token, variantId: fixture.variantId };
        await expect(
          withPassword('original-password', at(1_000)).beginSave.mutate(admission),
        ).rejects.toMatchObject({ data: { code: 'FORBIDDEN' } });
        const { id: saveId } = await withPassword('updated-password', at(1_000)).beginSave.mutate(
          admission,
        );

        await setPassword('final-password');
        const save = { token, saveId, formData: { __variant_id: fixture.variantId, c: '17' } };
        await expect(
          withPassword('updated-password', at(2_000)).save.mutate(save),
        ).rejects.toMatchObject({ data: { code: 'FORBIDDEN' } });
        await expect(
          withPassword('updated-password', at(2_000)).saveWorkspace.mutate({ token, saveId }),
        ).rejects.toMatchObject({
          data: { code: 'FORBIDDEN' },
          message: 'The current assessment password is required',
        });
        await withPassword('final-password', at(2_000)).save.mutate(save);

        const completion = await client(fixture, at(2_000)).context.query();
        expect(completion.canSave).toBe(false);
        expect(
          (await client(fixture, at(2_000)).status.query({ token: completion.token })).phase,
        ).toBe('grace');
        expect(
          await client(fixture, at(60_001)).finish.mutate({ token: completion.token }),
        ).toEqual({
          status: 'finished',
        });
      } finally {
        await setPassword(null);
      }
    });
  });

  test('keeps ordinary expiry restrictions and saves grace answers with their original credit without grading', async () => {
    const instructor = await getConfiguredUser();
    await withExam(async (fixture) => {
      const { token } = await client(fixture, start).context.query();
      const ordinary = await fetch(fixture.questionUrl, {
        method: 'POST',
        headers: { Cookie: cookie(at(1_000), fixture.mode) },
        body: new URLSearchParams({
          __csrf_token: fixture.questionCsrfToken,
          __action: 'save',
          __variant_id: fixture.variantId,
          c: '99',
        }),
      });
      expect(ordinary.status).toBe(403);
      const grace = client(fixture, at(1_000));
      const { id } = await grace.beginSave.mutate({ token, variantId: fixture.variantId });
      await expect(grace.saveWorkspace.mutate({ token, saveId: id })).rejects.toMatchObject({
        data: { code: 'FORBIDDEN' },
      });
      await expect(
        grace.save.mutate({ token, saveId: id, formData: { __variant_id: '0', c: '17' } }),
      ).rejects.toMatchObject({ data: { code: 'BAD_REQUEST' } });
      await grace.save.mutate({
        token,
        saveId: id,
        formData: { __variant_id: fixture.variantId, c: '17' },
      });
      const submission = await latestSubmission(fixture);
      expect(submission).toMatchObject({
        raw_submitted_answer: { c: '17' },
        submitted_answer: { c: 17 },
        credit: 100,
        grace_period: true,
        graded_at: null,
      });
      const log = await selectAssessmentInstanceLog(fixture.assessmentInstanceId, false);
      expect(log).toContainEqual(
        expect.objectContaining({
          event_name: 'Submission',
          data: expect.objectContaining({ grace_period: true }),
        }),
      );
      await withConfig({ features: { 'exam-grace-period': false } }, () =>
        withUser(instructor, async () => {
          const page = await helperClient.fetchCheerio(
            `${siteUrl}/pl/course_instance/${courseInstanceId}/instructor/assessment_instance/${fixture.assessmentInstanceId}`,
          );
          expect(page.status).toBe(200);
          expect(
            page
              .$('#logTable .badge')
              .filter((_, badge) => page.$(badge).text() === 'Grace period'),
          ).toHaveLength(1);
        }),
      );
    });
  });

  test('retries a completed save without duplicating it or delaying finalization', async () => {
    await withExam(async (fixture) => {
      const { token } = await client(fixture, start).context.query();
      const admission = await client(fixture, at(20_000)).beginSave.mutate({
        token,
        variantId: fixture.variantId,
      });
      const input = {
        token,
        saveId: admission.id,
        formData: { __variant_id: fixture.variantId, c: '17' },
      };
      const saved = await client(fixture, at(21_000)).save.mutate(input);
      expect(await client(fixture, at(31_000)).save.mutate(input)).toEqual(saved);
      expect(await client(fixture, at(34_000)).finish.mutate({ token })).toEqual({
        status: 'waiting',
      });
      expect(
        await client(fixture, at(EXAM_GRACE_FINALIZATION_DELAY_MS)).finish.mutate({ token }),
      ).toEqual({
        status: 'finished',
      });
      expect(await client(fixture, at(60_100)).save.mutate(input)).toEqual(saved);
      expect((await latestSubmission(fixture)).id).toBe(saved.submissionId);
      await expect(
        client(fixture, new Date(Date.parse(admission.expiresAt) + 1)).save.mutate(input),
      ).rejects.toMatchObject({ data: { code: 'FORBIDDEN' } });
    });
  });

  test('recovers the same admission after the cutoff without renewing it', async () => {
    await withExam(async (fixture) => {
      const { token } = await client(fixture, start).context.query();
      const saveId = randomUUID();
      const input = { token, saveId, variantId: fixture.variantId };
      const admission = await client(fixture, at(25_000)).beginSave.mutate({
        ...input,
        variantId: `0${fixture.variantId}`,
      });
      expect(admission.id).toBe(saveId);
      expect(await client(fixture, at(26_000)).beginSave.mutate(input)).toEqual(admission);
      const afterCutoff = client(fixture, at(EXAM_GRACE_SERVER_DURATION_MS + 1_000));
      expect(await afterCutoff.beginSave.mutate(input)).toEqual(admission);
      await expect(
        afterCutoff.beginSave.mutate({ ...input, saveId: randomUUID() }),
      ).rejects.toMatchObject({ data: { code: 'FORBIDDEN' } });
      await withExam(async (other) => {
        const { token: otherToken } = await client(other, start).context.query();
        await expect(
          client(other, at(25_000)).beginSave.mutate({
            token: otherToken,
            saveId,
            variantId: other.variantId,
          }),
        ).rejects.toMatchObject({ data: { code: 'FORBIDDEN' } });
        for (const previousSaveId of [saveId, randomUUID()]) {
          await expect(
            client(other, at(25_000)).beginSave.mutate({
              token: otherToken,
              saveId: randomUUID(),
              previousSaveId,
              variantId: other.variantId,
            }),
          ).rejects.toMatchObject({ data: { code: 'FORBIDDEN' } });
        }
      });
      await expect(
        client(fixture, new Date(admission.expiresAt)).beginSave.mutate(input),
      ).rejects.toMatchObject({ data: { code: 'FORBIDDEN' } });
    });
  });

  test('bounds save permission and lets abandoned saves expire before finalizing', async () => {
    await withExam(async (fixture) => {
      const { token, canSave } = await client(fixture, start).context.query();
      expect(canSave).toBe(true);
      await expect(
        client(fixture, at(-1)).beginSave.mutate({ token, variantId: fixture.variantId }),
      ).rejects.toMatchObject({ data: { code: 'FORBIDDEN' } });
      const grace = client(fixture, at(1_000));
      const completion = await grace.context.query();
      expect(completion.canSave).toBe(false);
      expect(await grace.status.query({ token: completion.token })).toMatchObject({
        phase: 'grace',
      });
      await expect(
        grace.beginSave.mutate({ token: completion.token, variantId: fixture.variantId }),
      ).rejects.toMatchObject({ data: { code: 'FORBIDDEN' } });
      const { id } = await grace.beginSave.mutate({ token, variantId: fixture.variantId });
      const save = {
        saveId: id,
        formData: { __variant_id: fixture.variantId, c: '17' },
      };
      await expect(grace.save.mutate({ ...save, token: completion.token })).rejects.toMatchObject({
        data: { code: 'FORBIDDEN' },
      });
      await grace.save.mutate({ ...save, token });
      expect(await client(fixture, at(30_000)).finish.mutate({ token: completion.token })).toEqual({
        status: 'waiting',
      });
      const pending = await client(fixture, at(34_000)).beginSave.mutate({
        token,
        variantId: fixture.variantId,
      });
      expect(
        await client(fixture, at(EXAM_GRACE_FINALIZATION_DELAY_MS)).finish.mutate({ token }),
      ).toEqual({
        status: 'waiting',
      });
      const timerFinished = await finishViaForm(
        fixture,
        at(EXAM_GRACE_FINALIZATION_DELAY_MS),
        'timeLimitFinish',
      );
      expect(timerFinished.status).toBe(302);
      expect((await selectAssessmentInstanceById(fixture.assessmentInstanceId)).open).toBe(true);
      expect(
        await client(fixture, new Date(Date.parse(pending.expiresAt) + 1)).finish.mutate({
          token: completion.token,
        }),
      ).toEqual({ status: 'finished' });
      expect((await selectAssessmentInstanceById(fixture.assessmentInstanceId)).open).toBe(false);
    });
  });

  test.each([true, false])(
    'saves the deadline workspace files and retries collection failures (previous submission: %s)',
    async (hasPreviousSubmission) => {
      await withExam(
        async (fixture) => {
          await tmp.withDir(
            async ({ path }) => {
              let contents = 'Previous workspace files';
              let zipNumber = 0;
              const getGradedFiles = vi
                .spyOn(workspace, 'getGradedFiles')
                .mockImplementation(async () => {
                  const zip = new JSZip();
                  zip.file('starter_code.c', contents);
                  const zipPath = join(path, `workspace-${zipNumber++}.zip`);
                  await writeFile(zipPath, await zip.generateAsync({ type: 'nodebuffer' }));
                  return zipPath;
                });
              const uploadedFile = {
                name: 'notes.txt',
                contents: Buffer.from('Uploaded notes').toString('base64'),
              };
              const rawAnswer = hasPreviousSubmission
                ? { notes: 'Previous answer', _files: [uploadedFile] }
                : {};
              try {
                if (hasPreviousSubmission) {
                  const variant = await queryRow(
                    sql.select_variant,
                    { variant_id: fixture.variantId },
                    VariantSchema,
                  );
                  const course = await selectCourseById('1');
                  const question = await selectQuestionByQid({
                    course_id: course.id,
                    qid: 'workspace',
                  });
                  await saveSubmission(
                    {
                      variant_id: variant.id,
                      user_id: fixture.user.id,
                      auth_user_id: fixture.user.id,
                      submitted_answer: structuredClone(rawAnswer),
                    },
                    variant,
                    question,
                    course,
                  );
                }
                expect(getGradedFiles.mock.calls.map(([, options]) => options?.deadline)).toEqual(
                  hasPreviousSubmission ? [undefined] : [],
                );
                contents = 'Deadline workspace files';
                const { token } = await client(fixture, start).context.query();
                const grace = client(fixture, at(1_000));
                const { id } = await grace.beginSave.mutate({
                  token,
                  variantId: fixture.variantId,
                });
                const previous = await queryOptionalRow(
                  sql.select_latest_submission,
                  { variant_id: fixture.variantId },
                  SubmissionSchema,
                );
                getGradedFiles.mockRejectedValueOnce(
                  new workspace.SubmissionFormatError(
                    'The workspace snapshot is not ready. Please try saving again.',
                  ),
                );
                await expect(
                  grace.saveWorkspace.mutate({ token, saveId: id }),
                ).rejects.toMatchObject({ data: { code: 'BAD_REQUEST' } });
                expect(
                  await queryOptionalRow(
                    sql.select_latest_submission,
                    { variant_id: fixture.variantId },
                    SubmissionSchema,
                  ),
                ).toEqual(previous);
                expect(await selectOptionalAssessmentInstanceGraceSave(id)).not.toBeNull();
                const saved = await grace.saveWorkspace.mutate({ token, saveId: id });
                expect(await selectOptionalAssessmentInstanceGraceSave(id)).toMatchObject({
                  submission_id: saved.submissionId,
                });
                expect(getGradedFiles).toHaveBeenLastCalledWith(expect.any(String), { deadline });
                const submission = await latestSubmission(fixture);
                expect(submission.raw_submitted_answer).toEqual(rawAnswer);
                expect(submission).toMatchObject({
                  grace_period: true,
                  graded_at: null,
                  broken: false,
                });
                const workspaceFiles = [
                  {
                    name: 'starter_code.c',
                    contents: Buffer.from(contents).toString('base64'),
                    source: 'workspace',
                  },
                ];
                expect(submission.submitted_answer?._files ?? []).toEqual([
                  ...(hasPreviousSubmission ? [uploadedFile] : []),
                  ...workspaceFiles,
                ]);

                const { id: formSaveId } = await grace.beginSave.mutate({
                  token,
                  variantId: fixture.variantId,
                });
                await grace.save.mutate({
                  token,
                  saveId: formSaveId,
                  formData: { __variant_id: fixture.variantId, notes: 'Changed answer' },
                });
                const formSubmission = await latestSubmission(fixture);
                expect(formSubmission.raw_submitted_answer).toEqual({ notes: 'Changed answer' });
                expect(formSubmission.submitted_answer?._files ?? []).toEqual(workspaceFiles);
                expect(getGradedFiles).toHaveBeenLastCalledWith(expect.any(String), { deadline });
              } finally {
                getGradedFiles.mockRestore();
              }
            },
            { unsafeCleanup: true },
          );
        },
        { workspace: true },
      );
    },
  );

  test.each([
    {
      timing: 'arrives before the deadline and finishes parsing during grace',
      receivedAt: at(-1_000),
      parsedAt: at(1_000),
      admitted: false,
    },
    {
      timing: 'arrives during grace and finishes parsing one millisecond before finalization',
      receivedAt: at(EXAM_GRACE_SERVER_DURATION_MS - 1_000),
      parsedAt: at(EXAM_GRACE_FINALIZATION_DELAY_MS - 1),
      admitted: true,
    },
    {
      timing: 'arrives exactly at the server cutoff',
      receivedAt: at(EXAM_GRACE_SERVER_DURATION_MS),
      parsedAt: at(EXAM_GRACE_SERVER_DURATION_MS + 1_000),
      admitted: false,
    },
  ])('uses the arrival time when a request $timing', async ({ receivedAt, parsedAt, admitted }) => {
    await withExam(async (fixture) => {
      const { token } = await client(fixture, start).context.query();
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        vi.setSystemTime(receivedAt);
        // The emulated request date is read only after body parsing finishes.
        const begin = await delayMutation(
          fixture,
          'beginSave',
          { token, variantId: fixture.variantId },
          parsedAt,
        );
        vi.setSystemTime(parsedAt);
        try {
          expect(await client(fixture, parsedAt).finish.mutate({ token })).toEqual({
            status: 'waiting',
          });
        } finally {
          begin.release();
        }
        expect((await begin.result).status).toBe(admitted ? 200 : 403);
      } finally {
        vi.useRealTimers();
      }
      expect((await selectAssessmentInstanceById(fixture.assessmentInstanceId)).open).toBe(true);
      const afterCutoff = client(fixture, at(EXAM_GRACE_FINALIZATION_DELAY_MS));
      expect(await afterCutoff.finish.mutate({ token })).toEqual({
        status: admitted ? 'waiting' : 'finished',
      });
    });
  });

  test('rejects a save whose admission expires while waiting for the assessment lock', async () => {
    await withExam(async (fixture) => {
      const { token } = await client(fixture, start).context.query();
      const grace = client(fixture, at(1_000));
      const { id, expiresAt } = await grace.beginSave.mutate({
        token,
        variantId: fixture.variantId,
      });
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        vi.setSystemTime(at(1_000));
        const { save } = await runInTransactionAsync(async () => {
          await execute(sql.lock_assessment_instance, {
            assessment_instance_id: fixture.assessmentInstanceId,
          });
          const save = grace.save
            .mutate({
              token,
              saveId: id,
              formData: { __variant_id: fixture.variantId, c: '17' },
            })
            .catch((error: unknown) => error);
          await expect
            .poll(() => queryScalar(sql.is_blocking_other_transaction, z.boolean()), {
              timeout: 5_000,
            })
            .toBe(true);
          vi.setSystemTime(new Date(expiresAt));
          return { save };
        });
        expect(await save).toMatchObject({ data: { code: 'FORBIDDEN' } });
      } finally {
        vi.useRealTimers();
      }
    });
  });

  test('keeps a delayed admitted upload ahead of finalization after the server cutoff', async () => {
    await withExam(async (fixture) => {
      const { token } = await client(fixture, start).context.query();
      const { id: saveId } = await client(fixture, at(34_000)).beginSave.mutate({
        token,
        variantId: fixture.variantId,
      });
      const upload = await delayMutation(
        fixture,
        'save',
        { token, saveId, formData: { __variant_id: fixture.variantId, c: '17' } },
        at(36_000),
      );
      try {
        expect(
          await client(fixture, at(EXAM_GRACE_FINALIZATION_DELAY_MS)).finish.mutate({ token }),
        ).toEqual({
          status: 'waiting',
        });
      } finally {
        upload.release();
      }
      expect((await upload.result).status).toBe(200);
      expect((await latestSubmission(fixture)).raw_submitted_answer).toEqual({ c: '17' });
      expect(
        await client(fixture, at(EXAM_GRACE_FINALIZATION_DELAY_MS + 100)).finish.mutate({ token }),
      ).toEqual({
        status: 'finished',
      });
    });
  });

  test('does not reopen an exam that the student finished manually', async () => {
    await withExam(async (fixture) => {
      const { token } = await client(fixture, start).context.query();
      const finished = await finishViaForm(fixture, start, 'finish');
      expect(finished.status).toBe(302);
      expect((await selectAssessmentInstanceById(fixture.assessmentInstanceId)).open).toBe(false);
      await expect(
        client(fixture, at(1_000)).beginSave.mutate({ token, variantId: fixture.variantId }),
      ).rejects.toMatchObject({ data: { code: 'FORBIDDEN' } });
    });
  });

  test('ignores PrairieTest exams on an override even for the targeted student', () =>
    runInTransactionAndRollback(async () => {
      const users = await generateAndEnrollUsers({
        count: 2,
        course_instance_id: courseInstanceId,
      });
      const assessment = await selectAssessmentByTid({
        course_instance_id: courseInstanceId,
        tid: 'exam21-afterCompleteTimeLimit',
      });
      const examUuid = exam1AutomaticTestSuite.examUuid;
      await execute(sql.link_pt_exam_to_enrollment_override, {
        assessment_id: assessment.id,
        course_instance_id: courseInstanceId,
        user_id: users[0].id,
        exam_uuid: examUuid,
      });

      const nativeDeadline = at(60_000);
      for (const user of users) {
        await withPTReservation(
          { userId: user.id, accessStart: start, accessEnd: deadline, examUuid },
          async () => {
            const expiry = await resolveExamGraceDeadline({
              assessmentId: assessment.id,
              assessmentInstance: { date: start, date_limit: nativeDeadline, mode: 'Exam' },
              userId: user.id,
              examAccessEnd: null,
            });
            expect(expiry).toEqual({
              deadline: nativeDeadline,
              source: 'assessment',
              reservationId: null,
            });
          },
        );
      }
    }));

  test.each(['beginSave', 'save', 'finish'] as const)(
    'rejects %s when a proctor concurrently changes the controlling deadline',
    async (procedure) => {
      const [user] = await generateAndEnrollUsers({
        count: 1,
        course_instance_id: courseInstanceId,
      });
      await withConfig({ features: { 'exam-grace-period': true } }, () =>
        withUser(user, () =>
          withPTReservation(
            {
              userId: user.id,
              accessStart: start,
              accessEnd: deadline,
              examUuid: exam1AutomaticTestSuite.examUuid,
            },
            async () => {
              const fixture = await createFixture(user, { prairieTest: true });
              if (procedure === 'finish') {
                await execute(sql.set_assessment_instance_dates, {
                  assessment_instance_id: fixture.assessmentInstanceId,
                  date: start,
                  date_limit: at(-10_000),
                });
              }
              const grace = client(
                fixture,
                procedure === 'finish' ? at(61_000) : at(1_000),
                'Public',
              );
              const { token, source } = await (
                procedure === 'finish' ? grace : client(fixture, start)
              ).context.query();
              expect(source).toBe(procedure === 'finish' ? 'assessment' : 'prairietest');
              const begin = () => grace.beginSave.mutate({ token, variantId: fixture.variantId });
              const saveId = procedure === 'save' ? (await begin()).id : null;
              const { pending } = await runInTransactionAsync(async () => {
                await execute(sql.set_pt_reservation_end, {
                  user_id: user.id,
                  access_end: procedure === 'finish' ? at(-20_000) : at(120_000),
                });
                const mutate = async () => {
                  if (procedure === 'finish') return await grace.finish.mutate({ token });
                  if (saveId === null) return await begin();
                  return await grace.save.mutate({
                    token,
                    saveId,
                    formData: { __variant_id: fixture.variantId, c: '17' },
                  });
                };
                const pending = mutate().catch((error: unknown) => error);
                // Token verification sees the previous deadline until the proctor's update commits.
                await expect
                  .poll(() => queryScalar(sql.is_blocking_other_transaction, z.boolean()), {
                    timeout: 5_000,
                  })
                  .toBe(true);
                return { pending };
              });
              expect(await pending).toMatchObject({ data: { code: 'FORBIDDEN' } });
              expect((await selectAssessmentInstanceById(fixture.assessmentInstanceId)).open).toBe(
                true,
              );
            },
          ),
        ),
      );
    },
  );

  test.each(['modern', 'legacy'] as const)(
    'allows bounded PrairieTest recovery after ordinary access ends (%s)',
    async (accessModel) => {
      const [user, other] = await generateAndEnrollUsers({
        count: 2,
        course_instance_id: courseInstanceId,
      });
      const assessment = await selectAssessmentByTid({
        course_instance_id: courseInstanceId,
        tid: 'exam1-automaticTestSuite',
      });
      if (accessModel === 'legacy') {
        await execute(sql.enable_legacy_pt_rule, {
          assessment_id: assessment.id,
          exam_uuid: exam1AutomaticTestSuite.examUuid,
        });
      }
      try {
        await withConfig({ features: { 'exam-grace-period': true } }, () =>
          withUser(user, () =>
            withPTReservation(
              {
                userId: user.id,
                accessStart: start,
                accessEnd: deadline,
                examUuid: exam1AutomaticTestSuite.examUuid,
              },
              async () => {
                const fixture = await createFixture(user, { prairieTest: true });
                await execute(sql.set_assessment_instance_dates, {
                  assessment_instance_id: fixture.assessmentInstanceId,
                  date: start,
                  date_limit: null,
                });
                const { token, source } = await client(fixture, start).context.query();
                expect(source).toBe('prairietest');
                const ordinary = await fetch(fixture.questionUrl, {
                  headers: { Cookie: cookie(at(1_000), 'Public') },
                });
                expect(ordinary.status).toBe(403);
                const grace = client(fixture, at(1_000), 'Public');
                await expect(grace.status.query()).resolves.toMatchObject({
                  phase: 'grace',
                  source: 'prairietest',
                });
                const expectForbidden = (request: Promise<unknown>) =>
                  expect(request).rejects.toMatchObject({ data: { code: 'FORBIDDEN' } });
                await withUser(other, async () => {
                  await expectForbidden(client(fixture, at(1_000), 'Public', other).status.query());
                });
                if (accessModel === 'legacy') {
                  await execute(sql.set_legacy_pt_password, {
                    assessment_id: assessment.id,
                    password: 'exam-password',
                  });
                  await expectForbidden(grace.status.query());
                }
                await expect(
                  client(fixture, at(1_000), 'Public', user, 'exam-password').status.query(),
                ).resolves.toMatchObject({ phase: 'grace' });
                await execute(sql.set_legacy_pt_password, {
                  assessment_id: assessment.id,
                  password: null,
                });
                const { id } = await grace.beginSave.mutate({
                  token,
                  variantId: fixture.variantId,
                });
                await grace.save.mutate({
                  token,
                  saveId: id,
                  formData: { __variant_id: fixture.variantId, c: '17' },
                });
                expect(
                  await client(fixture, at(60_001), 'Public').finish.mutate({ token }),
                ).toEqual({ status: 'expired' });
                expect(
                  (await selectAssessmentInstanceById(fixture.assessmentInstanceId)).open,
                ).toBe(true);
                await execute(sql.set_pt_reservation_end, {
                  user_id: user.id,
                  access_end: at(120_000),
                });
                await expect(grace.status.query({ token })).rejects.toMatchObject({
                  data: { code: 'FORBIDDEN' },
                });
                const extendedContext = await client(fixture, at(1_000)).context.query();
                expect(extendedContext.deadline).toBe(at(120_000).toISOString());
                if (accessModel === 'legacy') return;
                await execute(sql.set_assessment_instance_dates, {
                  assessment_instance_id: fixture.assessmentInstanceId,
                  date: start,
                  date_limit: at(150_000),
                });
                const late = client(fixture, at(211_000), 'Public');
                await expect(late.context.query()).rejects.toMatchObject({
                  data: { code: 'FORBIDDEN' },
                });
                const timerFinished = await finishViaForm(
                  { ...fixture, mode: 'Public' },
                  at(211_000),
                  'timeLimitFinish',
                );
                expect(timerFinished.status).toBe(302);
                expect(timerFinished.headers.get('location')).toMatch(/\?timeLimitExpired=true$/);
                expect(await late.finish.mutate({ token: extendedContext.token })).toEqual({
                  status: 'expired',
                });
                expect(
                  (await selectAssessmentInstanceById(fixture.assessmentInstanceId)).open,
                ).toBe(true);
              },
            ),
          ),
        );
      } finally {
        if (accessModel === 'legacy') {
          await execute(sql.restore_modern_pt_rule, { assessment_id: assessment.id });
        }
      }
    },
  );
});
