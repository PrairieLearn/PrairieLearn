import { randomUUID } from 'node:crypto';
import { mkdir, mkdtempDisposable, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { z } from 'zod';

import { execute, loadSqlEquiv, queryRow, queryScalar } from '@prairielearn/postgres';
import { generateSignedToken } from '@prairielearn/signed-token';
import { IdSchema } from '@prairielearn/zod';

import { selectAccessControlRulesForAssessment } from '../lib/assessment-access-control/data.js';
import * as assessmentLib from '../lib/assessment.js';
import * as authn from '../lib/authn.js';
import { dangerousFullSystemAuthz } from '../lib/authz-data-lib.js';
import { SUBMISSION_GRACE_PERIOD_SERVER_DURATION_MS } from '../lib/client/submission-grace-period.js';
import { config } from '../lib/config.js';
import { SubmissionSchema, type User, type Variant, VariantSchema } from '../lib/db-types.js';
import { saveSubmission } from '../lib/grading.js';
import { createGroup, getGroupConfig, getGroupInfo, updateGroupRoles } from '../lib/groups.js';
import { generateCsrfToken } from '../middlewares/csrfToken.js';
import { selectAssessmentInstanceById } from '../models/assessment-instance.js';
import { selectAssessmentByTid } from '../models/assessment.js';
import { selectCourseInstanceById } from '../models/course-instances.js';
import { selectCourseById } from '../models/course.js';
import { generateAndEnrollUsers } from '../models/enrollment.js';
import { selectQuestionById } from '../models/question.js';
import * as questionServers from '../question-servers/index.js';

import * as helperClient from './helperClient.js';
import { exam1AutomaticTestSuite, withPTReservation } from './helperExam.js';
import * as helperServer from './helperServer.js';
import { withUser } from './utils/auth.js';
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
  {
    prairieTest = false,
    workspace = false,
    tid,
  }: { prairieTest?: boolean; workspace?: boolean; tid?: string } = {},
) {
  const assessment = await selectAssessmentByTid({
    course_instance_id: courseInstanceId,
    tid:
      tid ??
      (prairieTest
        ? 'exam1-automaticTestSuite'
        : workspace
          ? 'exam23-printing'
          : 'exam21-afterCompleteTimeLimit'),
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

type SaveInput = Omit<ReturnType<typeof saveInput>, 'formData'> & {
  formData: Record<string, string | string[]> | null;
};

function saveForm(input: SaveInput) {
  return new URLSearchParams({
    ...input,
    __action: 'save',
    formData: JSON.stringify(input.formData),
  });
}

function gracePeriodClient(
  fixture: Fixture,
  date: Date,
  {
    mode = fixture.mode,
    password,
    sessionCookies,
    user = fixture.user,
  }: {
    mode?: Fixture['mode'];
    password?: string;
    sessionCookies?: string;
    user?: User;
  } = {},
) {
  const path = `${fixture.overviewPath}/submission_grace_period`;
  const headers = {
    Accept: 'application/json',
    Cookie: [cookie(date, mode, password), sessionCookies].filter(Boolean).join('; '),
  };
  const post = (body: URLSearchParams, signal?: AbortSignal) =>
    fetch(`${siteUrl}${path}`, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        ...headers,
        'X-CSRF-Token': generateCsrfToken({ url: path, authnUserId: user.id }),
      },
      body,
      signal,
    });
  return {
    status: () =>
      fetch(`${siteUrl}${path}`, {
        headers,
        redirect: 'manual',
      }),
    save: (input: SaveInput) => post(saveForm(input)),
    finish: (signal?: AbortSignal) => post(new URLSearchParams({ __action: 'finish' }), signal),
  };
}

async function successJson(request: Promise<Response>) {
  const response = await request;
  expect(response.status).toBe(200);
  return (await response.json()) as unknown;
}

async function withExam(
  callback: (fixture: Fixture) => Promise<void>,
  options: { workspace?: boolean; tid?: string } = {},
) {
  const [user] = await generateAndEnrollUsers({ count: 1, course_instance_id: courseInstanceId });
  await withConfig({ features: { 'submission-grace-period': true } }, () =>
    withUser(user, async () => callback(await createFixture(user, options))),
  );
}

async function withWorkspaceFiles(
  callback: (fixture: Fixture, answerPath: string, variant: Variant) => Promise<void>,
) {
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
      await withConfig({ workspaceHomeDirRoot: directory.path }, () =>
        callback(fixture, join(current, 'starter_code.c'), variant),
      );
    },
    { workspace: true },
  );
}

async function withPrairieTestExam(
  callback: (fixture: Fixture) => Promise<void>,
  { lockdownBrowser = false } = {},
) {
  const [user] = await generateAndEnrollUsers({ count: 1, course_instance_id: courseInstanceId });
  await withConfig({ features: { 'submission-grace-period': true } }, () =>
    withUser(user, () =>
      withPTReservation(
        {
          userId: user.id,
          accessStart: start,
          accessEnd: deadline,
          examUuid: exam1AutomaticTestSuite.examUuid,
          lockdownBrowser,
        },
        async () => callback(await createFixture(user, { prairieTest: true })),
      ),
    ),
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
  action: 'grade' | 'finish' | 'timeLimitFinish',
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
      __csrf_token: generateCsrfToken({ url: path, authnUserId: fixture.user.id }),
    }),
  });
}

describe('Submission grace period server', { concurrent: false }, () => {
  beforeAll(helperServer.before());
  afterAll(helperServer.after);

  test('enforces workspace plan grants when saving', async () => {
    await withExam(
      async (fixture) => {
        const grace = gracePeriodClient(fixture, at(1_000));
        await withConfig(
          {
            isEnterprise: true,
            features: {
              'submission-grace-period': true,
              'enforce-plan-grants-for-questions': true,
            },
          },
          async () => {
            const response = await grace.save(saveInput(fixture));
            expect(response.status).toBe(403);
            expect(await response.json()).toMatchObject({
              error: 'Access denied (plan grants missing)',
            });
          },
        );
      },
      { workspace: true },
    );
  });

  test('requires the assessment password to save during the grace period', async () => {
    await withExam(async (fixture) => {
      const setPassword = (password: string | null) =>
        execute(sql.set_assessment_password, {
          assessment_instance_id: fixture.assessmentInstanceId,
          password,
        });
      await setPassword('exam-password');
      try {
        const save = saveInput(fixture);
        expect((await gracePeriodClient(fixture, at(1_000)).save(save)).status).toBe(403);
        const authorized = gracePeriodClient(fixture, at(1_000), { password: 'exam-password' });
        await successJson(authorized.save(save));
        expect(await successJson(gracePeriodClient(fixture, at(60_001)).finish())).toEqual({
          status: 'finished',
        });
      } finally {
        await setPassword(null);
      }
    });
  });

  test('keeps ordinary expiry restrictions and saves grace period answers without grading', async () => {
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

      const save = saveInput(fixture);
      await successJson(gracePeriodClient(fixture, at(1_000)).save(save));
      expect(await latestSubmission(fixture)).toMatchObject({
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
    });
  });

  test('hides correct answers and rejects overview grading while the grace period accepts saves', async () => {
    await withExam(
      async (fixture) => {
        const questionDuringGrace = await helperClient.fetchCheerio(fixture.questionUrl, {
          headers: { cookie: cookie(at(1_000), fixture.mode) },
        });
        expect(questionDuringGrace.status).toBe(200);
        expect(questionDuringGrace.$('.grading-block.d-none')).toHaveLength(1);
        expect(questionDuringGrace.$('.answer-body').text().trim()).toBe('');

        const saved = z
          .object({ submissionId: IdSchema })
          .parse(await successJson(gracePeriodClient(fixture, at(1_000)).save(saveInput(fixture))));

        const panels = await successJson(
          fetch(
            `${fixture.questionUrl}variant/${fixture.variantId}/submission/${saved.submissionId}?render_score_panels=true`,
            { headers: { Cookie: cookie(at(2_000), fixture.mode) } },
          ),
        );
        expect(panels).toMatchObject({ answerPanel: null });

        const gradeAttempt = await finishViaForm(fixture, at(2_000), 'grade');
        expect(gradeAttempt.status).toBe(403);
        expect((await latestSubmission(fixture)).graded_at).toBeNull();
        expect((await selectAssessmentInstanceById(fixture.assessmentInstanceId)).open).toBe(true);

        const afterCutoff = at(SUBMISSION_GRACE_PERIOD_SERVER_DURATION_MS + 1_000);
        expect(await successJson(gracePeriodClient(fixture, afterCutoff).finish())).toEqual({
          status: 'finished',
        });

        const questionAfterFinish = await helperClient.fetchCheerio(fixture.questionUrl, {
          headers: { cookie: cookie(afterCutoff, fixture.mode) },
        });
        expect(questionAfterFinish.status).toBe(200);
        expect(questionAfterFinish.$('.grading-block:not(.d-none)')).toHaveLength(1);
        expect(questionAfterFinish.$('.answer-body').text().trim()).not.toBe('');
      },
      { tid: 'exam18-lockpoints' },
    );
  });

  test('checks submission access immediately before the native time limit while still allowing Finish', async () => {
    await withExam(async (fixture) => {
      const [rule] = await selectAccessControlRulesForAssessment(fixture.assessment);
      const dueDate = rule.rule.dateControl!.due!.date!;
      const grace = gracePeriodClient(fixture, new Date(dueDate.getTime() + 2_000));

      await setInstanceDates(fixture.assessmentInstanceId, dueDate);
      expect(await successJson(grace.status())).toMatchObject({
        phase: 'grace_period',
        canSave: true,
      });
      await successJson(grace.save(saveInput(fixture, dueDate)));
      expect((await latestSubmission(fixture)).credit).toBe(100);

      const afterAccessEnds = new Date(dueDate.getTime() + 1_000);
      await setInstanceDates(fixture.assessmentInstanceId, afterAccessEnds);
      expect((await grace.save(saveInput(fixture, afterAccessEnds))).status).toBe(403);
      expect(await successJson(grace.status())).toMatchObject({
        phase: 'grace_period',
        canSave: false,
      });

      const afterCutoffDate = new Date(
        afterAccessEnds.getTime() + SUBMISSION_GRACE_PERIOD_SERVER_DURATION_MS + 1_000,
      );
      expect(
        (await gracePeriodClient(fixture, afterCutoffDate, { mode: 'Exam' }).finish()).status,
      ).toBe(403);
      const afterCutoff = gracePeriodClient(fixture, afterCutoffDate);
      expect(await successJson(afterCutoff.finish())).toEqual({ status: 'finished' });
      expect((await selectAssessmentInstanceById(fixture.assessmentInstanceId)).open).toBe(false);
      expect((await latestSubmission(fixture)).graded_at).not.toBeNull();
    });
  });

  test('rejects grace period requests from another student', async () => {
    await withExam(async (fixture) => {
      const [otherUser] = await generateAndEnrollUsers({
        count: 1,
        course_instance_id: courseInstanceId,
      });
      await withUser(otherUser, async () => {
        const duringGrace = gracePeriodClient(fixture, at(1_000), { user: otherUser });
        expect((await duringGrace.status()).status).toBe(403);
        expect((await duringGrace.save(saveInput(fixture))).status).toBe(403);

        const afterCutoff = gracePeriodClient(
          fixture,
          at(SUBMISSION_GRACE_PERIOD_SERVER_DURATION_MS + 1_000),
          {
            user: otherUser,
          },
        );
        expect((await afterCutoff.finish()).status).toBe(403);
      });
      expect((await selectAssessmentInstanceById(fixture.assessmentInstanceId)).open).toBe(true);
      expect(
        await queryScalar(sql.count_submissions, { variant_id: fixture.variantId }, z.number()),
      ).toBe(0);
    });
  });

  test('enforces team membership and role submit permissions', async () => {
    const assessment = await selectAssessmentByTid({
      course_instance_id: courseInstanceId,
      tid: 'exam16-groupWorkRoles',
    });
    const courseInstance = await selectCourseInstanceById(courseInstanceId);
    const [reflector, manager, recorder, outsider] = await generateAndEnrollUsers({
      count: 4,
      course_instance_id: courseInstanceId,
    });
    const group = await createGroup({
      course_instance: courseInstance,
      assessment,
      group_name: `gracegroup${Date.now().toString().slice(-6)}`,
      uids: [reflector.uid, manager.uid, recorder.uid],
      authn_user_id: reflector.id,
      authzData: dangerousFullSystemAuthz(),
    });
    const groupConfig = await getGroupConfig(assessment.id);
    const groupInfo = await getGroupInfo(group.id, groupConfig);
    const roleIdByName = new Map(
      groupInfo.rolesInfo!.groupRoles.map((role) => [role.role_name, role.id]),
    );
    await updateGroupRoles(
      {
        [`user_role_${roleIdByName.get('Reflector')}-${reflector.id}`]: 'on',
        [`user_role_${roleIdByName.get('Manager')}-${manager.id}`]: 'on',
        [`user_role_${roleIdByName.get('Recorder')}-${recorder.id}`]: 'on',
      },
      assessment.id,
      group.id,
      reflector.id,
      true,
      reflector.id,
    );

    const assessmentInstanceId = await assessmentLib.makeAssessmentInstance({
      assessment,
      user_id: reflector.id,
      authn_user_id: reflector.id,
      mode: 'Public',
      time_limit_min: 1,
      date: start,
      client_fingerprint_id: null,
    });
    await setInstanceDates(assessmentInstanceId, deadline);
    const instanceQuestionId = await queryScalar(
      sql.select_instance_question,
      { assessment_instance_id: assessmentInstanceId, qid: 'addNumbers' },
      IdSchema,
    );
    const questionUrl = `${siteUrl}/pl/course_instance/${courseInstanceId}/instance_question/${instanceQuestionId}/`;

    await withConfig({ features: { 'submission-grace-period': true } }, async () => {
      const variantId = await withUser(reflector, async () => {
        const page = await helperClient.fetchCheerio(questionUrl, {
          headers: { cookie: cookie(start, 'Public') },
        });
        expect(page.status).toBe(200);
        return helperClient.extractAndSaveVariantId({}, page.$, '.question-form');
      });
      const fixture: Fixture = {
        user: reflector,
        assessment,
        mode: 'Public',
        assessmentInstanceId,
        overviewPath: `/pl/course_instance/${courseInstanceId}/assessment_instance/${assessmentInstanceId}`,
        questionUrl,
        variantId,
        questionCsrfToken: '',
        sessionCookies: '',
      };

      await withUser(outsider, async () => {
        const client = gracePeriodClient(fixture, at(1_000), { user: outsider });
        expect((await client.status()).status).toBe(403);
        expect((await client.save(saveInput(fixture))).status).toBe(403);
        expect((await client.finish()).status).toBe(403);
      });

      await withUser(manager, async () => {
        const client = gracePeriodClient(fixture, at(1_000), { user: manager });
        expect((await client.save(saveInput(fixture))).status).toBe(403);
      });

      await withUser(reflector, async () => {
        await successJson(
          gracePeriodClient(fixture, at(1_000), { user: reflector }).save(saveInput(fixture)),
        );
      });
    });
  });

  test('confirms the same submission on a retry, including after Finish', async () => {
    await withExam(async (fixture) => {
      const save = saveInput(fixture);
      const grace = gracePeriodClient(fixture, at(20_000));
      const [first, retry] = await Promise.all([
        successJson(grace.save(save)),
        successJson(grace.save(save)),
      ]);
      expect(retry).toEqual(first);
      const finished = gracePeriodClient(fixture, at(120_000));
      expect(await successJson(finished.finish())).toEqual({ status: 'finished' });
      expect(await successJson(finished.save(save))).toEqual(first);
      expect(
        await queryScalar(sql.count_submissions, { variant_id: fixture.variantId }, z.number()),
      ).toBe(1);
    });
  });

  test('overlapping Finish requests both report finished and only grade once', async () => {
    await withExam(async (fixture) => {
      const grace = gracePeriodClient(
        fixture,
        at(SUBMISSION_GRACE_PERIOD_SERVER_DURATION_MS + 1_000),
      );
      const gradeAssessmentInstance = assessmentLib.gradeAssessmentInstance;
      using grade = vi.spyOn(assessmentLib, 'gradeAssessmentInstance');
      grade.mockImplementationOnce(async (options) => {
        // Finish the second request while the first still has grading outstanding.
        const second = await successJson(grace.finish(AbortSignal.timeout(5_000)));
        expect(second).toEqual({ status: 'finished' });
        await gradeAssessmentInstance(options);
      });

      expect(await successJson(grace.finish())).toEqual({ status: 'finished' });
      expect(grade).toHaveBeenCalledTimes(1);
    });
  });

  test('rejects a grace period save if Finish closes the exam during parsing', async () => {
    await withExam(async (fixture) => {
      const grace = gracePeriodClient(fixture, at(1_000));
      const previous = z
        .object({ submissionId: IdSchema })
        .parse(await successJson(grace.save(saveInput(fixture))));
      const questionModule = questionServers.getModule('Freeform');
      const parse = questionModule.parse;
      const parseSpy = vi.spyOn(questionModule, 'parse').mockImplementationOnce(async (...args) => {
        const result = await parse(...args);
        const afterCutoff = gracePeriodClient(
          fixture,
          at(SUBMISSION_GRACE_PERIOD_SERVER_DURATION_MS + 1_000),
        );
        // Bound the wait in case parsing still holds the lock that Finish needs.
        await successJson(afterCutoff.finish(AbortSignal.timeout(5_000)));
        return result;
      });
      try {
        const save = saveInput(fixture);
        save.formData.c = '23';
        expect((await grace.save(save)).status).toBe(403);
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

  test('bounds the grace period save window and rejects a stale deadline', async () => {
    await withExam(async (fixture) => {
      const save = saveInput(fixture);
      expect((await gracePeriodClient(fixture, at(-1_000)).save(save)).status).toBe(403);
      const grace = gracePeriodClient(fixture, at(1_000));
      expect(await successJson(grace.status())).toMatchObject({
        phase: 'grace_period',
      });
      expect((await grace.save(saveInput(fixture, at(-1)))).status).toBe(403);
      expect(await successJson(gracePeriodClient(fixture, at(30_000)).finish())).toEqual({
        status: 'waiting',
      });
      const afterCutoff = gracePeriodClient(
        fixture,
        at(SUBMISSION_GRACE_PERIOD_SERVER_DURATION_MS + 1_000),
      );
      expect((await afterCutoff.save(save)).status).toBe(403);
      expect(await successJson(afterCutoff.finish())).toEqual({
        status: 'finished',
      });
      expect((await selectAssessmentInstanceById(fixture.assessmentInstanceId)).open).toBe(false);
    });
  });

  test('saves workspace files on retry when there is no previous submission', async () => {
    await withWorkspaceFiles(async (fixture, answerPath) => {
      await writeFile(answerPath, 'my answer');
      const grace = gracePeriodClient(fixture, at(1_000));
      const input = { ...saveInput(fixture), formData: null };
      await withConfig({ workspaceMaxGradedFilesSize: 1 }, async () => {
        expect((await grace.save(input)).status).toBe(400);
      });
      await successJson(grace.save(input));
      const submission = await latestSubmission(fixture);
      expect(submission).toMatchObject({
        broken: false,
        graded_at: null,
        grace_period_save_uuid: input.saveId,
      });
      expect(submission.raw_submitted_answer).toEqual({});
      expect(submission.submitted_answer?._files).toEqual([
        {
          name: 'starter_code.c',
          source: 'workspace',
          contents: Buffer.from('my answer').toString('base64'),
        },
      ]);
    });
  });

  test('retries a workspace save with the newer answer from a concurrent question save', async () => {
    await withWorkspaceFiles(async (fixture, answerPath) => {
      await writeFile(answerPath, 'my workspace files');
      const grace = gracePeriodClient(fixture, at(1_000));
      const workspace = { ...saveInput(fixture), formData: null };
      const question = saveInput(fixture);
      const questionModule = questionServers.getModule('Freeform');
      const parse = questionModule.parse;
      using parseSpy = vi.spyOn(questionModule, 'parse');
      parseSpy.mockImplementationOnce(async (...args) => {
        const result = await parse(...args);
        await successJson(grace.save(question));
        return result;
      });

      expect((await grace.save(workspace)).status).toBe(409);
      expect((await latestSubmission(fixture)).grace_period_save_uuid).toBe(question.saveId);
      await successJson(grace.save(workspace));
      expect(await latestSubmission(fixture)).toMatchObject({
        grace_period_save_uuid: workspace.saveId,
        raw_submitted_answer: { c: '17' },
      });
    });
  });

  test('replaces workspace files and preserves other answers from the previous submission', async () => {
    await withWorkspaceFiles(async (fixture, answerPath, variant) => {
      const course = await selectCourseById(variant.course_id);
      const question = await selectQuestionById(variant.question_id);
      const upload = { name: 'notes.txt', contents: Buffer.from('notes').toString('base64') };
      await writeFile(answerPath, 'before expiry');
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
      await writeFile(answerPath, 'saved after expiry');
      const input = { ...saveInput(fixture), formData: null };
      await successJson(gracePeriodClient(fixture, at(1_000)).save(input));
      const submission = await latestSubmission(fixture);
      expect(submission.raw_submitted_answer).toEqual({
        notes: 'Keep my answer',
        _files: [upload],
      });
      expect(submission.submitted_answer?._files).toEqual([
        upload,
        {
          name: 'starter_code.c',
          source: 'workspace',
          contents: Buffer.from('saved after expiry').toString('base64'),
        },
      ]);
    });
  });

  test('redirects timer forms to the overview and records the grace period Finish that closes the exam', async () => {
    await withExam(async (fixture) => {
      const afterCutoff = at(SUBMISSION_GRACE_PERIOD_SERVER_DURATION_MS + 1_000);
      for (const path of [fixture.overviewPath, new URL(fixture.questionUrl).pathname]) {
        const redirect = await finishViaForm(fixture, at(1_000), 'timeLimitFinish', { path });
        expect(redirect.status).toBe(302);
        expect(redirect.headers.get('location')).toBe(fixture.overviewPath);
      }
      expect((await selectAssessmentInstanceById(fixture.assessmentInstanceId)).open).toBe(true);

      const userAgent = 'submission-grace-period-finish-test';
      await successJson(
        finishViaForm(fixture, afterCutoff, 'finish', {
          path: `${fixture.overviewPath}/submission_grace_period`,
          headers: { 'User-Agent': userAgent },
        }),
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
      expect((await gracePeriodClient(fixture, at(1_000)).save(saveInput(fixture))).status).toBe(
        403,
      );
    });
  });

  test('requires LockDown Browser for new grace period saves but confirms an already-saved answer in either browser', async () => {
    // Establish the fixture session with the same browser flag as a PrairieTest sign-in.
    const loadUser = authn.loadUser;
    using login = vi.spyOn(authn, 'loadUser');
    login.mockImplementationOnce((req, res, params, options) =>
      loadUser(req, res, params, { ...options, lockdownBrowser: true }),
    );
    await withPrairieTestExam(
      async (fixture) => {
        const save = saveInput(fixture);
        const regular = gracePeriodClient(fixture, at(1_000), { mode: 'Public' });
        const lockdown = gracePeriodClient(fixture, at(1_000), {
          mode: 'Public',
          sessionCookies: fixture.sessionCookies,
        });
        expect((await regular.save(save)).status).toBe(403);
        const saved = await successJson(lockdown.save(save));
        expect(await successJson(regular.save(save))).toEqual(saved);
      },
      { lockdownBrowser: true },
    );
  });

  test('saves after a PrairieTest reservation ends without closing the exam', async () => {
    await withPrairieTestExam(async (fixture) => {
      const ordinary = await fetch(fixture.questionUrl, {
        headers: { Cookie: cookie(at(1_000), 'Public') },
      });
      expect(ordinary.status).toBe(403);
      const grace = gracePeriodClient(fixture, at(1_000), { mode: 'Public' });
      expect(await successJson(grace.status())).toMatchObject({
        phase: 'grace_period',
        source: 'prairietest',
        canSave: true,
      });
      await successJson(grace.save(saveInput(fixture)));
      expect((await latestSubmission(fixture)).mode).toBe('Exam');
      expect(
        await successJson(gracePeriodClient(fixture, at(60_001), { mode: 'Public' }).finish()),
      ).toEqual({ status: 'expired' });
      expect((await selectAssessmentInstanceById(fixture.assessmentInstanceId)).open).toBe(true);

      await execute(sql.set_pt_reservation_end, {
        user_id: fixture.user.id,
        access_end: at(120_000),
      });
      expect((await grace.save(saveInput(fixture))).status).toBe(403);
      expect(await successJson(gracePeriodClient(fixture, at(1_000)).status())).toMatchObject({
        phase: 'active',
        deadline: at(120_000).toISOString(),
      });

      await setInstanceDates(fixture.assessmentInstanceId, at(150_000));
      const timerFinished = await finishViaForm(
        { ...fixture, mode: 'Public' },
        at(211_000),
        'timeLimitFinish',
      );
      expect(timerFinished.status).toBe(302);
      expect(timerFinished.headers.get('location')).toBe(fixture.overviewPath);
      expect((await selectAssessmentInstanceById(fixture.assessmentInstanceId)).open).toBe(true);
    });
  });

  test('saves after a PrairieTest reservation ends with legacy access rules and ignores non-matching UID rules', async () => {
    const assessment = await selectAssessmentByTid({
      course_instance_id: courseInstanceId,
      tid: 'exam1-automaticTestSuite',
    });
    const otherExamUuid = '00000000-0000-0000-0000-000000000002';
    await execute(sql.enable_legacy_pt_rule, {
      assessment_id: assessment.id,
      number: 10001,
      exam_uuid: exam1AutomaticTestSuite.examUuid,
      uids: null,
    });
    await execute(sql.enable_legacy_pt_rule, {
      assessment_id: assessment.id,
      number: 10002,
      exam_uuid: otherExamUuid,
      uids: ['someone-else@example.com'],
    });
    try {
      await withPrairieTestExam(async (fixture) => {
        await execute(sql.add_pt_reservation, {
          user_id: fixture.user.id,
          access_start: start,
          access_end: at(120_000),
          exam_uuid: otherExamUuid,
        });
        await successJson(
          gracePeriodClient(fixture, at(1_000), { mode: 'Public' }).save(saveInput(fixture)),
        );
        expect((await latestSubmission(fixture)).mode).toBe('Exam');
      });
    } finally {
      await execute(sql.restore_modern_pt_rule, { assessment_id: assessment.id });
    }
  });

  test('matches modern UUID precedence when overlapping PrairieTest reservations exist', async () => {
    const assessment = await selectAssessmentByTid({
      course_instance_id: courseInstanceId,
      tid: 'exam1-automaticTestSuite',
    });
    const earlierUuid = '00000000-0000-0000-0000-000000000001';
    await execute(sql.add_modern_pt_exam, {
      assessment_id: assessment.id,
      exam_uuid: earlierUuid,
    });
    try {
      await withPrairieTestExam(async (fixture) => {
        await execute(sql.set_pt_reservation_end, {
          user_id: fixture.user.id,
          access_end: at(120_000),
        });
        await execute(sql.add_pt_reservation, {
          user_id: fixture.user.id,
          access_start: start,
          access_end: deadline,
          exam_uuid: earlierUuid,
        });
        expect(await successJson(gracePeriodClient(fixture, at(-1_000)).status())).toMatchObject({
          phase: 'active',
          deadline: deadline.toISOString(),
        });
      });
    } finally {
      await execute(sql.delete_modern_pt_exam, { exam_uuid: earlierUuid });
    }
  });
});
