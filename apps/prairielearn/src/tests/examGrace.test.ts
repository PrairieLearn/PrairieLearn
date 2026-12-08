import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtempDisposable, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createTRPCClient, httpLink } from '@trpc/client';
import superjson from 'superjson';
import { afterAll, assert, beforeAll, describe, expect, test, vi } from 'vitest';
import { z } from 'zod';

import {
  execute,
  loadSqlEquiv,
  queryRow,
  queryScalar,
  runInTransactionAsync,
} from '@prairielearn/postgres';
import { generatePrefixCsrfToken, generateSignedToken } from '@prairielearn/signed-token';
import { IdSchema } from '@prairielearn/zod';

import { makeAssessmentInstance, selectAssessmentInstanceLog } from '../lib/assessment.js';
import { EXAM_GRACE_SERVER_DURATION_MS } from '../lib/client/exam-grace.js';
import { getAssessmentInstanceTrpcUrl } from '../lib/client/url.js';
import { config } from '../lib/config.js';
import { SubmissionSchema, type User, VariantSchema } from '../lib/db-types.js';
import { resolveExamGraceDeadline } from '../lib/exam-grace-context.js';
import { features } from '../lib/features/index.js';
import { saveSubmission } from '../lib/grading.js';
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

async function getTimedContext(grace: ReturnType<typeof client>) {
  const context = await grace.context.query();
  assert.isNotNull(context);
  return context;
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

function saveInput(fixture: Fixture, token: string) {
  return {
    token,
    variantId: fixture.variantId,
    saveId: randomUUID(),
    formData: { __variant_id: fixture.variantId, c: '17' },
  };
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

async function delaySave(fixture: Fixture, token: string, date: Date) {
  const path = `${getAssessmentInstanceTrpcUrl({ courseInstanceId, assessmentInstanceId: fixture.assessmentInstanceId })}/examGrace.save`;
  const input = saveInput(fixture, token);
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
  const status = new Promise<number | undefined>((resolve, reject) => {
    pending.once('response', (response) => {
      response.resume();
      resolve(response.statusCode);
    });
    pending.once('error', reject);
  });
  pending.flushHeaders();
  await once(pending, 'continue');
  pending.write(body.slice(0, -1));
  return { release: () => pending.end(body.slice(-1)), status };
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
      const { token } = await getTimedContext(client(fixture, start));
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
      expect(await untimed.context.query()).toBeNull();
      await expect(untimed.save.mutate(saveInput(fixture, token))).rejects.toMatchObject({
        data: { code: 'FORBIDDEN' },
      });
      await withUser(otherUser, async () => {
        await expect(
          client(fixture, at(1_000), 'Public', otherUser).context.query(),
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
            const { token, canSave } = await getTimedContext(impersonating(start));
            expect(canSave).toBe(true);
            await expect(
              impersonating(at(1_000)).save.mutate(saveInput(fixture, token)),
            ).resolves.toHaveProperty('submissionId');
          } finally {
            await features.delete('exam-grace-period', { user_id: fixture.user.id });
          }
        }),
      );
    });
  });

  test('enforces workspace plan grants when saving', async () => {
    await withExam(
      async (fixture) => {
        const { token } = await getTimedContext(client(fixture, start));
        const grace = client(fixture, at(1_000));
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
            await expect(grace.save.mutate(saveInput(fixture, token))).rejects.toMatchObject(
              forbidden,
            );
          },
        );
      },
      { workspace: true },
    );
  });

  test('rechecks the current assessment password when saving', async () => {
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
        const { token } = await getTimedContext(withPassword('original-password'));

        await setPassword('updated-password');
        const blockedPage = await fetch(fixture.questionUrl, {
          redirect: 'manual',
          headers: { Cookie: cookie(start, fixture.mode, 'original-password') },
        });
        expect(blockedPage.status).toBe(302);
        expect(blockedPage.headers.get('location')).toBe('/pl/password');
        const save = saveInput(fixture, token);
        await expect(
          withPassword('original-password', at(1_000)).save.mutate(save),
        ).rejects.toMatchObject({ data: { code: 'FORBIDDEN' } });
        await withPassword('updated-password', at(1_000)).save.mutate(save);

        const completion = await getTimedContext(client(fixture, at(2_000)));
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
      const { token } = await getTimedContext(client(fixture, start));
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
      const save = saveInput(fixture, token);
      await expect(grace.save.mutate({ ...save, formData: null })).rejects.toMatchObject({
        data: { code: 'FORBIDDEN' },
      });
      await expect(
        grace.save.mutate({ ...save, formData: { __variant_id: '0', c: '17' } }),
      ).rejects.toMatchObject({ data: { code: 'BAD_REQUEST' } });
      await grace.save.mutate(save);
      const submission = await latestSubmission(fixture);
      expect(submission).toMatchObject({
        raw_submitted_answer: { c: '17' },
        submitted_answer: { c: 17 },
        credit: 100,
        grace_save_id: save.saveId,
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

  test('confirms the same submission on a retry, including after Finish', async () => {
    await withExam(async (fixture) => {
      const { token } = await getTimedContext(client(fixture, start));
      const save = saveInput(fixture, token);
      const grace = client(fixture, at(20_000));
      const [first, retry] = await Promise.all([grace.save.mutate(save), grace.save.mutate(save)]);
      expect(retry).toEqual(first);
      const finished = client(fixture, at(EXAM_GRACE_SERVER_DURATION_MS + 1_000));
      expect(await finished.finish.mutate({ token })).toEqual({ status: 'finished' });
      expect(await finished.save.mutate(save)).toEqual(first);
      await withExam(async (other) => {
        const grant = await getTimedContext(client(other, start));
        const otherSave = { ...saveInput(other, grant.token), saveId: save.saveId };
        await expect(
          client(other, at(EXAM_GRACE_SERVER_DURATION_MS + 1_000)).save.mutate(otherSave),
        ).rejects.toMatchObject({
          data: { code: 'FORBIDDEN' },
        });
      });
      expect(
        await queryScalar(sql.count_submissions, { variant_id: fixture.variantId }, z.number()),
      ).toBe(1);
    });
  });

  test('bounds the grace save window and requires an edit grant', async () => {
    await withExam(async (fixture) => {
      const { token, canSave } = await getTimedContext(client(fixture, start));
      expect(canSave).toBe(true);
      const save = saveInput(fixture, token);
      const forbidden = { data: { code: 'FORBIDDEN' } };
      await expect(client(fixture, at(-1_000)).save.mutate(save)).rejects.toMatchObject(forbidden);
      const grace = client(fixture, at(1_000));
      const completion = await getTimedContext(grace);
      expect(completion.canSave).toBe(false);
      expect(await grace.status.query({ token: completion.token })).toMatchObject({
        phase: 'grace',
      });
      await expect(grace.save.mutate({ ...save, token: completion.token })).rejects.toMatchObject(
        forbidden,
      );
      expect(await client(fixture, at(30_000)).finish.mutate({ token: completion.token })).toEqual({
        status: 'waiting',
      });
      const afterCutoff = client(fixture, at(EXAM_GRACE_SERVER_DURATION_MS + 1_000));
      await expect(afterCutoff.save.mutate(save)).rejects.toMatchObject(forbidden);
      expect(await afterCutoff.finish.mutate({ token: completion.token })).toEqual({
        status: 'finished',
      });
      expect((await selectAssessmentInstanceById(fixture.assessmentInstanceId)).open).toBe(false);
    });
  });

  test.each([false, true])(
    'collects live workspace files on Save (previous submission: %s)',
    async (hasPreviousSubmission) => {
      await withExam(
        async (fixture) => {
          const { variant, version } = await queryRow(
            sql.stop_workspace_for_variant,
            { variant_id: fixture.variantId },
            z.object({ variant: VariantSchema, version: z.coerce.number() }),
          );
          await using directory = await mkdtempDisposable(join(tmpdir(), 'exam-grace-'));
          const current = join(
            directory.path,
            `workspace-${variant.workspace_id}-${version}`,
            'current',
          );
          await mkdir(current, { recursive: true });
          await withConfig({ workspaceHomeDirRoot: directory.path }, async () => {
            const answerPath = join(current, 'starter_code.c');
            await writeFile(answerPath, 'before expiry');
            const upload = { name: 'notes.txt', contents: Buffer.from('notes').toString('base64') };
            if (hasPreviousSubmission) {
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
                  submitted_answer: {
                    notes: 'Keep my answer',
                    _files: [upload, { name: 'removed.c', contents: 'YQ==', source: 'workspace' }],
                  },
                },
                variant,
                question,
                course,
              );
            }
            const { token } = await getTimedContext(client(fixture, start));
            const grace = client(fixture, at(1_000));
            const input = { token, variantId: variant.id, saveId: randomUUID(), formData: null };
            await writeFile(answerPath, 'saved after expiry');
            await withConfig({ workspaceMaxGradedFilesSize: 1 }, async () => {
              await expect(grace.save.mutate(input)).rejects.toMatchObject({
                data: { code: 'BAD_REQUEST' },
              });
            });
            const saved = await grace.save.mutate(input);
            await writeFile(answerPath, 'changed after Save');
            expect(await grace.save.mutate(input)).toEqual(saved);
            const submission = await latestSubmission(fixture);
            expect(submission).toMatchObject({
              grace_save_id: input.saveId,
              graded_at: null,
              broken: false,
            });
            expect(submission.raw_submitted_answer).toEqual(
              hasPreviousSubmission ? { notes: 'Keep my answer', _files: [upload] } : {},
            );
            expect(submission.submitted_answer?._files).toEqual([
              ...(hasPreviousSubmission ? [upload] : []),
              {
                name: 'starter_code.c',
                source: 'workspace',
                contents: Buffer.from('saved after expiry').toString('base64'),
              },
            ]);
          });
        },
        { workspace: true },
      );
    },
  );

  test.each([
    {
      timing: 'arrives before the deadline and finishes uploading during grace',
      receivedAt: at(-1_000),
      parsedAt: at(1_000),
      finishFirst: false,
      accepted: false,
    },
    {
      timing: 'arrives during grace and finishes uploading after the cutoff on an open exam',
      receivedAt: at(1_000),
      parsedAt: at(EXAM_GRACE_SERVER_DURATION_MS + 2_000),
      finishFirst: false,
      accepted: true,
    },
    {
      timing: 'arrives during grace but Finish closes the exam before the upload completes',
      receivedAt: at(1_000),
      parsedAt: at(EXAM_GRACE_SERVER_DURATION_MS + 2_000),
      finishFirst: true,
      accepted: false,
    },
  ])(
    'uses the arrival time and exam state when a save $timing',
    async ({ receivedAt, parsedAt, finishFirst, accepted }) => {
      await withExam(async (fixture) => {
        const { token } = await getTimedContext(client(fixture, start));
        vi.useFakeTimers({ toFake: ['Date'] });
        try {
          vi.setSystemTime(receivedAt);
          // The emulated request date is read only after body parsing finishes.
          const upload = await delaySave(fixture, token, parsedAt);
          try {
            vi.setSystemTime(parsedAt);
            if (finishFirst) {
              await client(fixture, parsedAt).finish.mutate({ token });
            }
          } finally {
            upload.release();
          }
          expect(await upload.status).toBe(accepted ? 200 : 403);
          expect((await selectAssessmentInstanceById(fixture.assessmentInstanceId)).open).toBe(
            !finishFirst,
          );
        } finally {
          vi.useRealTimers();
        }
        expect(
          await queryScalar(sql.count_submissions, { variant_id: fixture.variantId }, z.number()),
        ).toBe(accepted ? 1 : 0);
      });
    },
  );

  test('does not reopen an exam that the student finished manually', async () => {
    await withExam(async (fixture) => {
      const { token } = await getTimedContext(client(fixture, start));
      const finished = await finishViaForm(fixture, start, 'finish');
      expect(finished.status).toBe(302);
      expect((await selectAssessmentInstanceById(fixture.assessmentInstanceId)).open).toBe(false);
      await expect(
        client(fixture, at(1_000)).save.mutate(saveInput(fixture, token)),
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

  test.each(['save', 'finish'] as const)(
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
              const { token, source } = await getTimedContext(
                procedure === 'finish' ? grace : client(fixture, start),
              );
              expect(source).toBe(procedure === 'finish' ? 'assessment' : 'prairietest');
              const { pending } = await runInTransactionAsync(async () => {
                await execute(sql.set_pt_reservation_end, {
                  user_id: user.id,
                  access_end: procedure === 'finish' ? at(-20_000) : at(120_000),
                });
                const request =
                  procedure === 'finish'
                    ? grace.finish.mutate({ token })
                    : grace.save.mutate(saveInput(fixture, token));
                const pending = request.catch((error: unknown) => error);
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
      const [user] = await generateAndEnrollUsers({
        count: 1,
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
                const { token, source } = await getTimedContext(client(fixture, start));
                expect(source).toBe('prairietest');
                const ordinary = await fetch(fixture.questionUrl, {
                  headers: { Cookie: cookie(at(1_000), 'Public') },
                });
                expect(ordinary.status).toBe(403);
                const grace = client(fixture, at(1_000), 'Public');
                await expect(grace.context.query()).rejects.toMatchObject({
                  data: { code: 'FORBIDDEN' },
                });
                await expect(grace.status.query({ token })).resolves.toMatchObject({
                  phase: 'grace',
                  source: 'prairietest',
                });
                await grace.save.mutate(saveInput(fixture, token));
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
                const extendedContext = await getTimedContext(client(fixture, at(1_000)));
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
