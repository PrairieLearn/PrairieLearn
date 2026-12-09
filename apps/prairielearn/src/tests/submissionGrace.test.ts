import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtempDisposable, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createTRPCClient, httpLink } from '@trpc/client';
import superjson from 'superjson';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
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

import { selectAccessControlRulesForAssessment } from '../lib/assessment-access-control/data.js';
import * as assessmentLib from '../lib/assessment.js';
import * as authn from '../lib/authn.js';
import { SUBMISSION_GRACE_SERVER_DURATION_MS } from '../lib/client/submission-grace.js';
import { getAssessmentInstanceTrpcUrl } from '../lib/client/url.js';
import { config } from '../lib/config.js';
import { SubmissionSchema, type User, VariantSchema } from '../lib/db-types.js';
import { features } from '../lib/features/index.js';
import { saveSubmission } from '../lib/grading.js';
import { resolveSubmissionGraceDeadline } from '../lib/submission-grace-context.js';
import * as requestDate from '../middlewares/date.js';
import { selectAssessmentInstanceById } from '../models/assessment-instance.js';
import { selectAssessmentByTid } from '../models/assessment.js';
import { selectCourseById } from '../models/course.js';
import { generateAndEnrollUsers } from '../models/enrollment.js';
import { selectQuestionByQid } from '../models/question.js';
import * as questionServers from '../question-servers/index.js';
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

function setInstanceDates(assessmentInstanceId: string, dateLimit: Date | null) {
  return execute(sql.set_assessment_instance_dates, {
    assessment_instance_id: assessmentInstanceId,
    date: start,
    date_limit: dateLimit,
  });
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
  const assessmentInstanceId = await assessmentLib.makeAssessmentInstance({
    assessment,
    user_id: user.id,
    authn_user_id: user.id,
    mode,
    time_limit_min: prairieTest ? null : 1,
    date: start,
    client_fingerprint_id: null,
  });
  // Instance creation uses the database clock, unlike the emulated request time.
  await setInstanceDates(assessmentInstanceId, prairieTest ? null : deadline);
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
    assessment,
    mode,
    assessmentInstanceId,
    overviewPath: `/pl/course_instance/${courseInstanceId}/assessment_instance/${assessmentInstanceId}`,
    questionUrl,
    variantId: helperClient.extractAndSaveVariantId({}, page.$, '.question-form'),
    questionCsrfToken: helperClient.getCSRFToken(page.$),
    sessionCookies: page.headers
      .getSetCookie()
      .map((value) => value.split(';')[0])
      .join('; '),
  };
}

type Fixture = Awaited<ReturnType<typeof createFixture>>;

function client(
  fixture: Fixture,
  date: Date,
  mode = fixture.mode,
  user = fixture.user,
  password?: string,
  extraCookies?: string,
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
          Cookie: [cookie(date, mode, password), extraCookies].filter(Boolean).join('; '),
        },
      }),
    ],
  }).submissionGrace;
}

async function withExam(
  callback: (fixture: Fixture) => Promise<void>,
  options: { workspace?: boolean } = {},
) {
  const [user] = await generateAndEnrollUsers({ count: 1, course_instance_id: courseInstanceId });
  await withConfig({ features: { 'submission-grace-period': true } }, () =>
    withUser(user, async () => callback(await createFixture(user, options))),
  );
}

function saveInput(fixture: Fixture, expectedDeadline = deadline) {
  return {
    deadline: expectedDeadline.toISOString(),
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

function finishViaForm(
  fixture: Fixture,
  date: Date,
  action: 'finish' | 'timeLimitFinish',
  {
    path = fixture.overviewPath,
    headers,
  }: { path?: string; headers?: Record<string, string> } = {},
) {
  return fetch(`${siteUrl}${path}`, {
    method: 'POST',
    redirect: 'manual',
    headers: { Cookie: cookie(date, fixture.mode), ...headers },
    body: new URLSearchParams({
      __action: action,
      __csrf_token: generatePrefixCsrfToken(
        { url: path, authn_user_id: fixture.user.id },
        config.secretKey,
      ),
    }),
  });
}

async function delaySave(fixture: Fixture, date: Date) {
  const path = `${getAssessmentInstanceTrpcUrl({ courseInstanceId, assessmentInstanceId: fixture.assessmentInstanceId })}/submissionGrace.save`;
  const input = saveInput(fixture);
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

describe('Submission grace server', { concurrent: false }, () => {
  beforeAll(helperServer.before());
  afterAll(helperServer.after);

  test('only allows the owner to use the saving period when the feature is enabled', async () => {
    await withExam(async (fixture) => {
      await withConfig({ features: { 'submission-grace-period': false } }, async () => {
        await expect(
          client(fixture, at(1_000)).save.mutate(saveInput(fixture)),
        ).rejects.toMatchObject({
          data: { code: 'FORBIDDEN' },
        });
      });
      const [otherUser] = await generateAndEnrollUsers({
        count: 1,
        course_instance_id: courseInstanceId,
      });
      await withUser(otherUser, async () => {
        const grace = client(fixture, at(1_000), 'Public', otherUser);
        await expect(grace.save.mutate(saveInput(fixture))).rejects.toMatchObject({
          data: { code: 'FORBIDDEN' },
        });
      });

      await setInstanceDates(fixture.assessmentInstanceId, null);
      const untimed = client(fixture, at(1_000));
      expect(await untimed.status.query()).toEqual({ phase: 'untimed' });
      await expect(untimed.save.mutate(saveInput(fixture))).rejects.toMatchObject({
        data: { code: 'FORBIDDEN' },
      });
      await withUser(otherUser, async () => {
        await expect(
          client(fixture, at(1_000), 'Public', otherUser).status.query(),
        ).rejects.toMatchObject({
          data: { code: 'FORBIDDEN' },
        });
      });
    });
  });

  test('uses the student feature setting when an instructor acts as that student', async () => {
    const instructor = await getConfiguredUser();
    await withExam(async (fixture) => {
      await withConfig({ features: { 'submission-grace-period': false } }, () =>
        withUser(instructor, async () => {
          const impersonating = (date: Date) =>
            client(
              fixture,
              date,
              fixture.mode,
              instructor,
              undefined,
              `pl2_requested_uid=${fixture.user.uid}`,
            );
          await features.enable('submission-grace-period', { user_id: instructor.id });
          try {
            await expect(
              impersonating(at(1_000)).save.mutate(saveInput(fixture)),
            ).rejects.toMatchObject({
              data: { code: 'FORBIDDEN' },
            });
          } finally {
            await features.delete('submission-grace-period', { user_id: instructor.id });
          }

          await features.enable('submission-grace-period', { user_id: fixture.user.id });
          try {
            await expect(
              impersonating(at(1_000)).save.mutate(saveInput(fixture)),
            ).resolves.toHaveProperty('submissionId');
          } finally {
            await features.delete('submission-grace-period', { user_id: fixture.user.id });
          }
        }),
      );
    });
  });

  test('enforces workspace plan grants when saving', async () => {
    await withExam(
      async (fixture) => {
        const grace = client(fixture, at(1_000));
        await withConfig(
          {
            isEnterprise: true,
            features: {
              'submission-grace-period': true,
              'enforce-plan-grants-for-questions': true,
            },
          },
          async () => {
            const forbidden = {
              data: { code: 'FORBIDDEN' },
              message: 'Access denied (plan grants missing)',
            };
            await expect(grace.save.mutate(saveInput(fixture))).rejects.toMatchObject(forbidden);
          },
        );
      },
      { workspace: true },
    );
  });

  test('rechecks the current assessment password when saving', async () => {
    await withExam(async (fixture) => {
      const withPassword = (password: string) =>
        client(fixture, at(1_000), fixture.mode, fixture.user, password);
      const setPassword = (password: string | null) =>
        execute(sql.set_assessment_password, {
          assessment_instance_id: fixture.assessmentInstanceId,
          password,
        });
      try {
        await setPassword('original-password');
        await expect(
          client(fixture, at(1_000)).save.mutate(saveInput(fixture)),
        ).rejects.toMatchObject({
          data: { code: 'FORBIDDEN' },
        });

        await setPassword('updated-password');
        const blockedPage = await fetch(fixture.questionUrl, {
          redirect: 'manual',
          headers: { Cookie: cookie(start, fixture.mode, 'original-password') },
        });
        expect(blockedPage.status).toBe(302);
        expect(blockedPage.headers.get('location')).toBe('/pl/password');
        const save = saveInput(fixture);
        await expect(withPassword('original-password').save.mutate(save)).rejects.toMatchObject({
          data: { code: 'FORBIDDEN' },
        });
        await withPassword('updated-password').save.mutate(save);

        expect((await client(fixture, at(2_000)).status.query()).phase).toBe('grace');
        expect(await client(fixture, at(60_001)).finish.mutate()).toEqual({
          status: 'finished',
        });
      } finally {
        await setPassword(null);
      }
    });
  });

  test('keeps ordinary expiry restrictions and saves grace answers without grading', async () => {
    const instructor = await getConfiguredUser();
    await withExam(async (fixture) => {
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
      const save = saveInput(fixture);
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
        grace_period_save_uuid: save.saveId,
        graded_at: null,
      });
      const log = await assessmentLib.selectAssessmentInstanceLog(
        fixture.assessmentInstanceId,
        false,
      );
      expect(log).toContainEqual(
        expect.objectContaining({
          event_name: 'Submission',
          data: expect.objectContaining({ grace_period: true }),
        }),
      );
      await withConfig({ features: { 'submission-grace-period': false } }, () =>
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

  test('checks submission access immediately before the native time limit', async () => {
    await withExam(async (fixture) => {
      const [rule] = await selectAccessControlRulesForAssessment(fixture.assessment);
      const dueDate = rule.rule.dateControl!.due!.date!;
      const grace = client(fixture, new Date(dueDate.getTime() + 2_000));
      const afterAccessEnds = new Date(dueDate.getTime() + 1_000);
      await setInstanceDates(fixture.assessmentInstanceId, afterAccessEnds);
      await expect(grace.save.mutate(saveInput(fixture, afterAccessEnds))).rejects.toMatchObject({
        data: { code: 'FORBIDDEN' },
      });

      await setInstanceDates(fixture.assessmentInstanceId, dueDate);
      await grace.save.mutate(saveInput(fixture, dueDate));
      expect((await latestSubmission(fixture)).credit).toBe(100);
    });
  });

  test('confirms the same submission on a retry, including after Finish', async () => {
    await withExam(async (fixture) => {
      const save = saveInput(fixture);
      const grace = client(fixture, at(20_000));
      const [first, retry] = await Promise.all([grace.save.mutate(save), grace.save.mutate(save)]);
      expect(retry).toEqual(first);
      const finished = client(fixture, at(120_000));
      expect(await finished.finish.mutate()).toEqual({ status: 'finished' });
      expect(await finished.save.mutate(save)).toEqual(first);
      await withExam(async (other) => {
        const otherSave = { ...saveInput(other), saveId: save.saveId };
        await expect(
          client(other, at(SUBMISSION_GRACE_SERVER_DURATION_MS + 1_000)).save.mutate(otherSave),
        ).rejects.toMatchObject({
          data: { code: 'FORBIDDEN' },
        });
      });
      expect(
        await queryScalar(sql.count_submissions, { variant_id: fixture.variantId }, z.number()),
      ).toBe(1);
    });
  });

  test('overlapping Finish requests both report finished and only grade once', async () => {
    await withExam(async (fixture) => {
      const grace = client(fixture, at(SUBMISSION_GRACE_SERVER_DURATION_MS + 1_000));
      const gradeAssessmentInstance = assessmentLib.gradeAssessmentInstance;
      using grade = vi.spyOn(assessmentLib, 'gradeAssessmentInstance');
      grade.mockImplementationOnce(async (options) => {
        // Finish the second request while the first still has grading outstanding.
        const second = await grace.finish.mutate(undefined, { signal: AbortSignal.timeout(5_000) });
        expect(second).toEqual({ status: 'finished' });
        await gradeAssessmentInstance(options);
      });

      expect(await grace.finish.mutate()).toEqual({ status: 'finished' });
      expect(grade).toHaveBeenCalledTimes(1);
    });
  });

  test('rejects a grace save if Finish closes the exam during parsing', async () => {
    await withExam(async (fixture) => {
      const grace = client(fixture, at(1_000));
      const previous = await grace.save.mutate(saveInput(fixture));
      const questionModule = questionServers.getModule('Freeform');
      const parse = questionModule.parse;
      const parseSpy = vi.spyOn(questionModule, 'parse').mockImplementationOnce(async (...args) => {
        const result = await parse(...args);
        const afterCutoff = client(fixture, at(SUBMISSION_GRACE_SERVER_DURATION_MS + 1_000));
        // Bound the wait in case parsing still holds the lock that Finish needs.
        await afterCutoff.finish.mutate(undefined, { signal: AbortSignal.timeout(5_000) });
        return result;
      });
      try {
        const save = saveInput(fixture);
        save.formData.c = '23';
        await expect(grace.save.mutate(save)).rejects.toMatchObject({
          data: { code: 'FORBIDDEN' },
        });
      } finally {
        parseSpy.mockRestore();
      }
      expect((await selectAssessmentInstanceById(fixture.assessmentInstanceId)).open).toBe(false);
      expect(await latestSubmission(fixture)).toMatchObject({
        id: previous.submissionId,
        raw_submitted_answer: { c: '17' },
      });
    });
  });

  test('bounds the grace save window and rejects a stale deadline', async () => {
    await withExam(async (fixture) => {
      const save = saveInput(fixture);
      const forbidden = { data: { code: 'FORBIDDEN' } };
      await expect(client(fixture, at(-1_000)).save.mutate(save)).rejects.toMatchObject(forbidden);
      const grace = client(fixture, at(1_000));
      expect(await grace.status.query()).toMatchObject({
        phase: 'grace',
      });
      await expect(grace.save.mutate(saveInput(fixture, at(-1)))).rejects.toMatchObject(forbidden);
      expect(await client(fixture, at(30_000)).finish.mutate()).toEqual({
        status: 'waiting',
      });
      const afterCutoff = client(fixture, at(SUBMISSION_GRACE_SERVER_DURATION_MS + 1_000));
      await expect(afterCutoff.save.mutate(save)).rejects.toMatchObject(forbidden);
      expect(await afterCutoff.finish.mutate()).toEqual({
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
          await using directory = await mkdtempDisposable(join(tmpdir(), 'submission-grace-'));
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
            const grace = client(fixture, at(1_000));
            const input = { ...saveInput(fixture), formData: null };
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
              grace_period_save_uuid: input.saveId,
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

  test('gives an on-time upload five seconds to finish arriving', async () => {
    await withExam(async (fixture) => {
      using receivedAt = vi.spyOn(requestDate, 'getRequestReceivedDate');
      receivedAt.mockReturnValue(at(SUBMISSION_GRACE_SERVER_DURATION_MS - 1));
      const uploadCutoff = SUBMISSION_GRACE_SERVER_DURATION_MS + 5_000;
      await expect(
        client(fixture, at(uploadCutoff)).save.mutate(saveInput(fixture)),
      ).resolves.toHaveProperty('submissionId');
      await expect(
        client(fixture, at(uploadCutoff + 1)).save.mutate(saveInput(fixture)),
      ).rejects.toMatchObject({ data: { code: 'FORBIDDEN' } });
    });
  });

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
      parsedAt: at(SUBMISSION_GRACE_SERVER_DURATION_MS + 2_000),
      finishFirst: false,
      accepted: true,
    },
    {
      timing: 'arrives during grace but Finish closes the exam before the upload completes',
      receivedAt: at(1_000),
      parsedAt: at(SUBMISSION_GRACE_SERVER_DURATION_MS + 2_000),
      finishFirst: true,
      accepted: false,
    },
  ])(
    'uses the arrival time and exam state when a save $timing',
    async ({ receivedAt, parsedAt, finishFirst, accepted }) => {
      await withExam(async (fixture) => {
        vi.useFakeTimers({ toFake: ['Date'] });
        try {
          vi.setSystemTime(receivedAt);
          // The emulated request date is read only after body parsing finishes.
          const upload = await delaySave(fixture, parsedAt);
          try {
            vi.setSystemTime(parsedAt);
            if (finishFirst) {
              await client(fixture, parsedAt).finish.mutate();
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

  test('timer forms return to the overview while waiting and record the closing request after grace', async () => {
    await withExam(async (fixture) => {
      for (const path of [fixture.overviewPath, new URL(fixture.questionUrl).pathname]) {
        const waiting = await finishViaForm(fixture, at(1_000), 'timeLimitFinish', { path });
        expect(waiting.status).toBe(302);
        expect(waiting.headers.get('location')).toBe(fixture.overviewPath);
      }
      expect((await selectAssessmentInstanceById(fixture.assessmentInstanceId)).open).toBe(true);

      const userAgent = 'submission-grace-finish-test';
      const finished = await finishViaForm(
        fixture,
        at(SUBMISSION_GRACE_SERVER_DURATION_MS + 1_000),
        'timeLimitFinish',
        { headers: { 'User-Agent': userAgent } },
      );
      expect(finished.status).toBe(302);
      expect(finished.headers.get('location')).toBe(
        `${fixture.overviewPath}?timeLimitExpired=true`,
      );
      expect((await selectAssessmentInstanceById(fixture.assessmentInstanceId)).open).toBe(false);
      const log = await assessmentLib.selectAssessmentInstanceLog(
        fixture.assessmentInstanceId,
        false,
      );
      expect(log.find((entry) => entry.event_name === 'Close')).toMatchObject({
        client_fingerprint: { user_agent: userAgent },
      });
    });
  });

  test('does not reopen an exam that the student finished manually', async () => {
    await withExam(async (fixture) => {
      const finished = await finishViaForm(fixture, start, 'finish');
      expect(finished.status).toBe(302);
      expect((await selectAssessmentInstanceById(fixture.assessmentInstanceId)).open).toBe(false);
      await expect(
        client(fixture, at(1_000)).save.mutate(saveInput(fixture)),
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
            const expiry = await resolveSubmissionGraceDeadline({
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
      await withConfig({ features: { 'submission-grace-period': true } }, () =>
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
                await setInstanceDates(fixture.assessmentInstanceId, at(-10_000));
              }
              const grace = client(
                fixture,
                procedure === 'finish' ? at(61_000) : at(1_000),
                'Public',
              );
              const { pending } = await runInTransactionAsync(async () => {
                await execute(sql.set_pt_reservation_end, {
                  user_id: user.id,
                  access_end: procedure === 'finish' ? at(-20_000) : at(120_000),
                });
                const request =
                  procedure === 'finish'
                    ? grace.finish.mutate()
                    : grace.save.mutate(saveInput(fixture));
                const pending = request.catch((error: unknown) => error);
                // The save or finish must recheck the deadline after the proctor releases the row.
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

  test('requires LockDown Browser for new grace saves but confirms an already-saved answer in either browser', async () => {
    const [user] = await generateAndEnrollUsers({ count: 1, course_instance_id: courseInstanceId });
    await withConfig({ features: { 'submission-grace-period': true } }, () =>
      withUser(user, () =>
        withPTReservation(
          {
            userId: user.id,
            accessStart: start,
            accessEnd: deadline,
            examUuid: exam1AutomaticTestSuite.examUuid,
            lockdownBrowser: true,
          },
          async () => {
            // Establish the fixture session with the same browser flag as a PrairieTest sign-in.
            const loadUser = authn.loadUser;
            using login = vi.spyOn(authn, 'loadUser');
            login.mockImplementationOnce((req, res, params, options) =>
              loadUser(req, res, params, { ...options, lockdownBrowser: true }),
            );
            const fixture = await createFixture(user, { prairieTest: true });
            const save = saveInput(fixture);
            const regular = client(fixture, at(1_000), 'Public');
            const lockdown = client(
              fixture,
              at(1_000),
              'Public',
              user,
              undefined,
              fixture.sessionCookies,
            );

            await expect(regular.save.mutate(save)).rejects.toMatchObject({
              data: { code: 'FORBIDDEN' },
            });
            const saved = await lockdown.save.mutate(save);
            expect(await regular.save.mutate(save)).toEqual(saved);
            expect(
              await queryScalar(
                sql.count_submissions,
                { variant_id: fixture.variantId },
                z.number(),
              ),
            ).toBe(1);
          },
        ),
      ),
    );
  });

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
        await withConfig({ features: { 'submission-grace-period': true } }, () =>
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
                const ordinary = await fetch(fixture.questionUrl, {
                  headers: { Cookie: cookie(at(1_000), 'Public') },
                });
                expect(ordinary.status).toBe(403);
                const grace = client(fixture, at(1_000), 'Public');
                expect(await grace.status.query()).toMatchObject({
                  phase: 'grace',
                  source: 'prairietest',
                });
                await grace.save.mutate(saveInput(fixture));
                expect((await latestSubmission(fixture)).mode).toBe('Exam');
                expect(await client(fixture, at(60_001), 'Public').finish.mutate()).toEqual({
                  status: 'expired',
                });
                expect(
                  (await selectAssessmentInstanceById(fixture.assessmentInstanceId)).open,
                ).toBe(true);
                await execute(sql.set_pt_reservation_end, {
                  user_id: user.id,
                  access_end: at(120_000),
                });
                await expect(grace.save.mutate(saveInput(fixture))).rejects.toMatchObject({
                  data: { code: 'FORBIDDEN' },
                });
                expect(await client(fixture, at(1_000)).status.query()).toMatchObject({
                  phase: 'active',
                  deadline: at(120_000).toISOString(),
                });
                if (accessModel === 'legacy') return;
                await setInstanceDates(fixture.assessmentInstanceId, at(150_000));
                const late = client(fixture, at(211_000), 'Public');
                const timerFinished = await finishViaForm(
                  { ...fixture, mode: 'Public' },
                  at(211_000),
                  'timeLimitFinish',
                );
                expect(timerFinished.status).toBe(302);
                expect(timerFinished.headers.get('location')).toMatch(/\?timeLimitExpired=true$/);
                expect(await late.finish.mutate()).toEqual({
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
