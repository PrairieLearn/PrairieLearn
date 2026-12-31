import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { z } from 'zod';

import { execute, loadSqlEquiv, queryOptionalRow, queryRow } from '@prairielearn/postgres';
import { generatePrefixCsrfToken } from '@prairielearn/signed-token';

import {
  deleteAllAssessmentInstancesForAssessment,
  gradeAssessmentInstance,
  makeAssessmentInstance,
  selectAssessmentInstanceLastSubmissionDate,
  selectAssessmentInstanceLog,
} from '../lib/assessment.js';
import {
  getAssessmentTrpcUrl,
  getInstanceQuestionUrl,
  getInstructorUnsavedSubmissionPreviewUrl,
} from '../lib/client/url.js';
import { config } from '../lib/config.js';
import {
  type Assessment,
  InstanceQuestionSchema,
  SubmissionSchema,
  type User,
  VariantSchema,
} from '../lib/db-types.js';
import * as externalGrader from '../lib/externalGrader.js';
import * as grading from '../lib/grading.js';
import * as workspace from '../lib/workspace.js';
import { selectAssessmentInstanceById } from '../models/assessment-instance.js';
import { selectAssessmentByShortName } from '../models/assessment.js';
import { insertCourseInstancePermissions } from '../models/course-permissions.js';
import { updateCourseQuestionsReceiveUserData } from '../models/course.js';
import { generateAndEnrollUsers } from '../models/enrollment.js';
import { insertGradingJob, updateGradingJobAfterGrading } from '../models/grading-job.js';
import {
  selectOptionalUnsavedSubmission,
  upsertUnsavedSubmission,
} from '../models/unsaved-submission.js';
import { resetVariantsForInstanceQuestion } from '../models/variant.js';
import * as questionServers from '../question-servers/index.js';
import * as userContext from '../question-servers/user-context.js';
import { createAssessmentTrpcClient } from '../trpc/assessment/client.js';

import * as helperClient from './helperClient.js';
import * as helperServer from './helperServer.js';
import { getConfiguredUser, withUser } from './utils/auth.js';
import { withConfig } from './utils/config.js';

const sql = loadSqlEquiv(import.meta.url);
const siteUrl = `http://localhost:${config.serverPort}`;
const courseInstanceId = '1';
const enabled = {
  'unsaved-submissions-ui': true,
  'unsaved-submissions-instructor-promotion': true,
};

describe('Instructor unsaved submission recovery', { concurrent: false }, () => {
  let student: User;
  let otherGroupMember: User;
  let editor: User;
  let viewer: User;
  let groupAssessment: Assessment;
  let otherAssessment: Assessment;
  let assessmentInstanceId: string;
  let otherInstanceId: string;
  let groupQuestion: Awaited<ReturnType<typeof openQuestion>>;

  function createClient(user: User, assessmentId = groupAssessment.id) {
    const url = getAssessmentTrpcUrl({ courseInstanceId, assessmentId });
    return createAssessmentTrpcClient({
      csrfToken: generatePrefixCsrfToken({ url, authn_user_id: user.id }, config.secretKey),
      courseInstanceId,
      assessmentId,
      urlBase: siteUrl,
    });
  }

  function createInstance(assessment: Assessment) {
    return makeAssessmentInstance({
      assessment,
      user_id: student.id,
      authn_user_id: student.id,
      mode: 'Public',
      time_limit_min: null,
      date: new Date(),
      client_fingerprint_id: null,
    });
  }

  function closeExam(assessment_instance_id: string) {
    return gradeAssessmentInstance({
      assessment_instance_id,
      user_id: student.id,
      authn_user_id: student.id,
      requireOpen: true,
      close: true,
      ignoreGradeRateLimit: true,
      ignoreRealTimeGradingDisabled: true,
      client_fingerprint_id: null,
    });
  }

  async function openQuestion(assessment_instance_id: string, qid: string) {
    const selectQuestion = () =>
      queryRow(
        sql.select_instance_question,
        { assessment_instance_id, qid },
        InstanceQuestionSchema,
      );
    const { id: instance_question_id } = await selectQuestion();
    const url =
      siteUrl +
      getInstanceQuestionUrl({ courseInstanceId, instanceQuestionId: instance_question_id });
    const page = await helperClient.fetchCheerio(url);
    const variant_id = page.$('input[name="__variant_id"]').val() as string;
    const variant = await queryRow(sql.select_variant, { variant_id }, VariantSchema);
    return { instance_question_id, variant_id, variant, url, selectQuestion, $: page.$ };
  }

  async function seedDraft(
    user = student,
    submittedAnswer: Record<string, string> = { c: String(groupQuestion.variant.true_answer!.c) },
    question = groupQuestion,
  ) {
    const key = {
      instance_question_id: question.instance_question_id,
      user_id: user.id,
      variant_id: question.variant_id,
    };
    await upsertUnsavedSubmission({
      ...key,
      credit: 25,
      raw_submitted_answer: submittedAnswer,
      uuid: randomUUID(),
    });
    const draft = (await selectOptionalUnsavedSubmission(key))!;
    return {
      input: { unsaved_submission_id: draft.id, revision: draft.revision },
      select: () => selectOptionalUnsavedSubmission(key),
    };
  }

  function preview(
    input: { unsaved_submission_id: string; revision: string },
    instanceId = assessmentInstanceId,
  ) {
    return helperClient.fetchCheerio(
      siteUrl +
        getInstructorUnsavedSubmissionPreviewUrl({
          courseInstanceId,
          assessmentInstanceId: instanceId,
          unsavedSubmissionId: input.unsaved_submission_id,
          revision: input.revision,
        }),
    );
  }

  function promote(
    input: { unsaved_submission_id: string; revision: string },
    assessmentId = groupAssessment.id,
  ) {
    return withUser(editor, () =>
      createClient(editor, assessmentId).unsavedSubmissions.promote.mutate(input),
    );
  }

  function latestSubmission(variant_id = groupQuestion.variant_id) {
    return queryOptionalRow(sql.select_latest_submission, { variant_id }, SubmissionSchema);
  }

  beforeAll(helperServer.before());
  afterAll(helperServer.after);
  beforeAll(async () => {
    student = await getConfiguredUser();
    [otherGroupMember, editor, viewer] = await generateAndEnrollUsers({
      count: 3,
      course_instance_id: courseInstanceId,
    });
    for (const [user, role] of [
      [editor, 'Student Data Editor'],
      [viewer, 'Student Data Viewer'],
    ] as const) {
      await insertCourseInstancePermissions({
        course_id: '1',
        course_instance_id: courseInstanceId,
        user_id: user.id,
        course_instance_role: role,
        authn_user_id: student.id,
      });
    }
    groupAssessment = await selectAssessmentByShortName({
      course_instance_id: courseInstanceId,
      short_name: 'exam14-groupWork',
    });
    otherAssessment = await selectAssessmentByShortName({
      course_instance_id: courseInstanceId,
      short_name: 'hw2-miscProblems',
    });
    otherInstanceId = await createInstance(otherAssessment);
    await createClient(student).assessmentGroups.addGroup.mutate({
      groupName: 'RecoveryGroup',
      uids: `${student.uid},${otherGroupMember.uid}`,
    });
    await updateCourseQuestionsReceiveUserData({
      course_id: '1',
      old_questions_receive_user_data: false,
      questions_receive_user_data: true,
      user_id: student.id,
      authn_user_id: student.id,
    });
  });

  beforeEach(async () => {
    await deleteAllAssessmentInstancesForAssessment(groupAssessment.id, student.id);
    assessmentInstanceId = await createInstance(groupAssessment);
    groupQuestion = await openQuestion(assessmentInstanceId, 'addNumbers');
  });

  test('limits preview to staff with view access and promotion to editors with both flags enabled', async () => {
    const { input } = await seedDraft();
    await withConfig({ features: enabled }, async () => {
      await withUser(otherGroupMember, async () => {
        expect((await preview(input)).status).toBe(403);
        await expect(
          createClient(otherGroupMember).unsavedSubmissions.promote.mutate(input),
        ).rejects.toMatchObject({ data: { code: 'FORBIDDEN' } });
      });
      await withUser(viewer, async () => {
        expect((await preview(input)).status).toBe(200);
        await expect(
          createClient(viewer).unsavedSubmissions.promote.mutate(input),
        ).rejects.toMatchObject({ data: { code: 'FORBIDDEN' } });
      });
      await withUser(editor, async () => {
        expect((await preview(input, otherInstanceId)).status).toBe(404);
        await expect(
          createClient(editor, otherAssessment.id).unsavedSubmissions.promote.mutate(input),
        ).rejects.toMatchObject({ data: { code: 'NOT_FOUND' } });
      });
    });
    await withConfig({ features: { ...enabled, 'unsaved-submissions-ui': false } }, async () => {
      await withUser(viewer, async () => expect((await preview(input)).status).toBe(403));
      await expect(promote(input)).rejects.toMatchObject({ data: { code: 'FORBIDDEN' } });
    });
    await withConfig(
      { features: { ...enabled, 'unsaved-submissions-instructor-promotion': false } },
      async () => {
        await expect(promote(input)).rejects.toMatchObject({ data: { code: 'FORBIDDEN' } });
      },
    );
    expect(await latestSubmission()).toBeNull();
  });

  test('grades the selected group draft after closure using the captured credit', async () => {
    const mine = await seedDraft();
    const theirs = await seedDraft(otherGroupMember, { c: 'unfinished' });
    const { variant_id } = groupQuestion;
    await execute(sql.set_open, { variant_id, open: false });
    const context = vi.spyOn(userContext, 'buildQuestionUserContext');
    try {
      await withConfig({ features: enabled }, async () => {
        const { submission_id, gradingFailed } = await promote(mine.input);
        expect(gradingFailed).toBe(false);
        expect(await latestSubmission()).toMatchObject({
          id: submission_id,
          variant_id,
          auth_user_id: editor.id,
          recovered_from_user_id: student.id,
          credit: 25,
          score: 1,
          graded_at: expect.any(Date),
          client_fingerprint_id: null,
        });
      });
      expect(await Promise.all(context.mock.results.map((result) => result.value))).toContainEqual({
        user: null,
        group: {
          name: 'RecoveryGroup',
          members: expect.arrayContaining([
            expect.objectContaining({ uid: student.uid }),
            expect.objectContaining({ uid: otherGroupMember.uid }),
          ]),
        },
      });
    } finally {
      context.mockRestore();
    }
    expect(await selectAssessmentInstanceLog(assessmentInstanceId, false)).toContainEqual(
      expect.objectContaining({
        event_name: 'Recovered submission',
        auth_user_uid: editor.uid,
        data: expect.objectContaining({ draft_author: student.uid }),
      }),
    );
    expect((await selectAssessmentInstanceById(assessmentInstanceId)).score_perc).toBe(25);
    expect(await mine.select()).toBeNull();
    expect((await theirs.select())!.raw_submitted_answer).toEqual({ c: 'unfinished' });
    expect(
      await queryRow(
        sql.select_open,
        { variant_id },
        z.object({
          assessment_open: z.boolean(),
          question_open: z.boolean(),
          variant_open: z.boolean(),
        }),
      ),
    ).toEqual({ assessment_open: false, question_open: false, variant_open: false });
  });

  test.each([
    { laterSave: false, minutes: 10 },
    { laterSave: true, minutes: 20 },
  ])(
    'uses student activity for exam duration and LTI submission time (later save: $laterSave)',
    async ({ laterSave, minutes }) => {
      const draft = await seedDraft(otherGroupMember);
      if (laterSave) await helperClient.saveOrGrade(groupQuestion.url, { c: '-1' }, 'save');
      const start = new Date(Date.now() - 2 * 60 * 60_000);
      await execute(sql.set_recovery_timeline, {
        assessment_instance_id: assessmentInstanceId,
        variant_id: groupQuestion.variant_id,
        start,
      });
      const { id, revision, updated_at } = (await draft.select())!;
      await withConfig({ features: enabled }, () =>
        promote({ unsaved_submission_id: id, revision }),
      );
      const submission = (await latestSubmission())!;
      expect(submission.recovered_from_date).toEqual(updated_at);
      const lastActivity = new Date(start.getTime() + minutes * 60_000);
      expect(submission.date!.getTime()).toBeGreaterThan(lastActivity.getTime());

      await closeExam(assessmentInstanceId);
      expect((await selectAssessmentInstanceById(assessmentInstanceId)).duration).toBe(
        minutes * 60_000,
      );
      expect(await selectAssessmentInstanceLastSubmissionDate(assessmentInstanceId)).toEqual(
        lastActivity,
      );
    },
  );

  test('allows recovery only after the exam closes for a question with real-time grading disabled', async () => {
    const exam = await selectAssessmentByShortName({
      course_instance_id: courseInstanceId,
      short_name: 'exam17-mixedRealTimeGrading',
    });
    const instanceId = await createInstance(exam);
    const question = await openQuestion(instanceId, 'addNumbers');
    const draft = await seedDraft(
      student,
      { c: String(question.variant.true_answer!.c) },
      question,
    );
    await withConfig({ features: enabled }, async () => {
      await expect(promote(draft.input, exam.id)).rejects.toMatchObject({
        data: { code: 'BAD_REQUEST' },
        message: expect.stringContaining('after the exam closes'),
      });
      expect(await latestSubmission(question.variant_id)).toBeNull();

      await closeExam(instanceId);
      await promote(draft.input, exam.id);
      expect(await latestSubmission(question.variant_id)).toMatchObject({ score: 1 });
    });
  });

  test('keeps another group member’s draft without grading a solved homework variant again', async () => {
    const homework = await selectAssessmentByShortName({
      course_instance_id: courseInstanceId,
      short_name: 'hw6-templateGroupWork2',
    });
    await createClient(student, homework.id).assessmentGroups.addGroup.mutate({
      groupName: 'HomeworkRecovery',
      uids: [student.uid, otherGroupMember.uid, viewer.uid].join(','),
    });
    const question = await openQuestion(await createInstance(homework), 'demo/demoNewton-page2');
    const answer = { F: String(question.variant.true_answer!.F) };
    const draft = await seedDraft(otherGroupMember, answer, question);
    await helperClient.saveOrGrade(question.url, answer, 'grade');
    expect((await question.selectQuestion()).auto_points).toBe(1);
    await withConfig({ features: enabled }, async () => {
      await expect(promote(draft.input, homework.id)).rejects.toMatchObject({
        data: { code: 'BAD_REQUEST' },
      });
    });
    expect((await question.selectQuestion()).auto_points).toBe(1);
    expect(await draft.select()).not.toBeNull();
  });

  test('leaves the draft and points alone when an exam has no attempts left', async () => {
    const draft = await seedDraft();
    await execute(sql.set_attempts_exhausted, {
      instance_question_id: groupQuestion.instance_question_id,
    });
    await withConfig({ features: enabled }, async () => {
      await expect(promote(draft.input)).rejects.toMatchObject({ data: { code: 'BAD_REQUEST' } });
    });
    expect(await latestSubmission()).toBeNull();
    expect(await draft.select()).not.toBeNull();
    expect((await groupQuestion.selectQuestion()).auto_points).toBe(4);
  });

  test('rejects a promotion and preview based on a stale revision', async () => {
    const stale = await seedDraft();
    const replacement = await seedDraft(student, { c: 'newer' });
    await withConfig({ features: enabled }, async () => {
      await withUser(editor, async () => expect((await preview(stale.input)).status).toBe(409));
      await expect(promote(stale.input)).rejects.toMatchObject({ data: { code: 'CONFLICT' } });
    });
    expect((await replacement.select())!.raw_submitted_answer).toEqual({ c: 'newer' });
    expect(await latestSubmission()).toBeNull();
  });

  test('warns only while a submission newer than the selected group draft is being graded', async () => {
    const older = await seedDraft(otherGroupMember);
    await helperClient.saveOrGrade(groupQuestion.url, { c: '1' }, 'save');
    const newer = await seedDraft(student);
    const warning = async (draft: typeof older) =>
      withUser(editor, async () => (await preview(draft.input)).$('.alert-warning').text());

    await withConfig({ features: enabled }, async () => {
      expect(await warning(older)).toBe('');
      const job = await insertGradingJob({
        submission_id: (await latestSubmission())!.id,
        authn_user_id: student.id,
      });
      expect(await warning(older)).toContain('A newer submission is being graded');
      expect(await warning(newer)).toBe('');

      await updateGradingJobAfterGrading({
        grading_job_id: job.id,
        gradable: true,
        broken: false,
        score: 1,
      });
      expect(await warning(older)).toBe('');
    });
  });

  test('shows incomplete numeric input in the captured answer data', async () => {
    const { input } = await seedDraft(student, { c: '1e' });
    const { $ } = await withConfig({ features: enabled }, () =>
      withUser(viewer, () => preview(input)),
    );
    expect(JSON.parse($('details pre code').text())).toEqual({ c: '1e' });
  });

  test('does not record course issues when a draft preview fails', async () => {
    const answer = { c: '1e' };
    const { input } = await seedDraft(student, answer);
    const questionModule = questionServers.getModule('Freeform');
    const { parse, render } = questionModule;
    using _parse = vi.spyOn(questionModule, 'parse').mockImplementationOnce(async (...args) => ({
      ...(await parse(...args)),
      courseIssues: [new Error('Preview parse warning')],
    }));
    using _render = vi.spyOn(questionModule, 'render').mockImplementationOnce(async (args) => ({
      ...(await render(args)),
      courseIssues: [Object.assign(new Error('Preview render failed'), { fatal: true })],
    }));

    const { $ } = await withConfig({ features: enabled }, () =>
      withUser(viewer, () => preview(input)),
    );
    expect($('.alert').text()).toContain('could not display this draft');
    expect(JSON.parse($('pre code').text())).toEqual(answer);
    expect(await execute(sql.select_variant_issues, { variant_id: groupQuestion.variant_id })).toBe(
      0,
    );
  });

  test('keeps a reset draft available for inspection only', async () => {
    const draft = await seedDraft();
    await resetVariantsForInstanceQuestion({
      assessment_instance_id: assessmentInstanceId,
      unsafe_instance_question_id: groupQuestion.instance_question_id,
      authn_user_id: editor.id,
    });
    await withConfig({ features: enabled }, async () => {
      await withUser(viewer, async () => {
        const response = await preview(draft.input);
        expect(response.status).toBe(200);
        expect(await response.text()).toContain(groupQuestion.variant.true_answer!.c.toString());
      });
      await expect(promote(draft.input)).rejects.toMatchObject({ data: { code: 'BAD_REQUEST' } });
    });
    expect(await draft.select()).not.toBeNull();
  });

  test.each([
    { newerSubmission: false, status: 'unanswered' },
    { newerSubmission: true, status: 'grading' },
  ])(
    'a late recovery result after a homework reset leaves the question $status',
    async ({ newerSubmission, status }) => {
      const homework = await selectAssessmentByShortName({
        course_instance_id: courseInstanceId,
        short_name: 'hw9-internalExternalManual',
      });
      await deleteAllAssessmentInstancesForAssessment(homework.id, student.id);
      const assessment_instance_id = await createInstance(homework);
      const question = await openQuestion(assessment_instance_id, 'externalGrade/alpine');
      const field = question.$('input[name^=_file_editor]').attr('name')!;
      const answer = { [field]: Buffer.from('correct').toString('base64') };
      const draft = await seedDraft(student, answer, question);
      using begin = vi.spyOn(externalGrader, 'beginGradingJob').mockResolvedValue(undefined);
      await withConfig({ features: enabled }, () => promote(draft.input, homework.id));
      expect((await question.selectQuestion()).status).toBe('grading');

      await resetVariantsForInstanceQuestion({
        assessment_instance_id,
        unsafe_instance_question_id: question.instance_question_id,
        authn_user_id: editor.id,
      });
      if (newerSubmission) await helperClient.saveOrGrade(question.url, answer, 'grade');
      expect(begin).toHaveBeenCalledTimes(newerSubmission ? 2 : 1);

      const job = await updateGradingJobAfterGrading({
        grading_job_id: begin.mock.calls[0][0],
        gradable: true,
        broken: false,
        score: 1,
      });
      expect(job.grading_request_canceled_at).toBeInstanceOf(Date);
      expect(await question.selectQuestion()).toMatchObject({
        status,
        points: 0,
        number_attempts: 0,
      });
    },
  );

  test('a fatal parse leaves the draft and the previous submission untouched', async () => {
    await helperClient.saveOrGrade(groupQuestion.url, { c: '-1' }, 'save');
    const previous = await latestSubmission();
    const draft = await seedDraft();
    const module = questionServers.getModule('Freeform');
    const originalParse = module.parse;
    const parse = vi.spyOn(module, 'parse').mockImplementationOnce(async (...args) => {
      const result = await originalParse(...args);
      result.courseIssues.push(Object.assign(new Error('Recovery parse failed'), { fatal: true }));
      return result;
    });
    try {
      await withConfig({ features: enabled }, async () => {
        await expect(promote(draft.input)).rejects.toMatchObject({ data: { code: 'BAD_REQUEST' } });
      });
    } finally {
      parse.mockRestore();
    }
    expect(await draft.select()).not.toBeNull();
    expect(await latestSubmission()).toEqual(previous);
  });

  test('keeps the workspace warning when showing raw draft data', async () => {
    const question = await openQuestion(otherInstanceId, 'workspace');
    const answer = { c: 'my answer' };
    const { input } = await seedDraft(student, answer, question);
    const { $ } = await withConfig({ features: enabled }, () =>
      withUser(editor, () => preview(input, otherInstanceId)),
    );
    expect($('.alert').text().replace(/\s+/g, ' ')).toContain(
      'Saving it uses the current workspace files.',
    );
    expect(JSON.parse($('pre code').text())).toEqual(answer);
  });

  test('an unavailable workspace leaves the original individual draft recoverable', async () => {
    const question = await openQuestion(otherInstanceId, 'workspace');
    const draft = await seedDraft(student, { c: 'my answer' }, question);
    const files = vi
      .spyOn(workspace, 'getGradedFiles')
      .mockRejectedValue(new workspace.SubmissionFormatError('Workspace is still launching'));
    const context = vi.spyOn(userContext, 'buildQuestionUserContext');
    try {
      await withConfig({ features: enabled }, async () => {
        await expect(promote(draft.input, otherAssessment.id)).rejects.toMatchObject({
          data: { code: 'BAD_REQUEST' },
        });
      });
      expect(files).toHaveBeenCalled();
      expect(await Promise.all(context.mock.results.map((result) => result.value))).toContainEqual({
        user: expect.objectContaining({ uid: student.uid }),
        group: null,
      });
    } finally {
      files.mockRestore();
      context.mockRestore();
    }
    expect(await draft.select()).not.toBeNull();
    expect(await latestSubmission(question.variant_id)).toBeNull();
  });

  test('reports a grading failure after saving without creating another submission', async () => {
    const draft = await seedDraft();
    const grade = vi
      .spyOn(grading, 'gradeVariant')
      .mockRejectedValueOnce(new Error('Grading unavailable'));
    try {
      await withConfig({ features: enabled }, async () => {
        const result = await promote(draft.input);
        expect(result).toEqual({
          submission_id: (await latestSubmission())!.id,
          gradingFailed: true,
        });
        await expect(promote(draft.input)).rejects.toMatchObject({ data: { code: 'NOT_FOUND' } });
      });
    } finally {
      grade.mockRestore();
    }
    expect(await draft.select()).toBeNull();
  });
});
