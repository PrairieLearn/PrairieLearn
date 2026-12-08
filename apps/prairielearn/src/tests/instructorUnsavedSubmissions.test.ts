import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import * as path from 'node:path';
import { setImmediate } from 'node:timers/promises';

import { GetObjectCommand, PutObjectCommand, S3 } from '@aws-sdk/client-s3';
import { SQSClient } from '@aws-sdk/client-sqs';
import fs from 'fs-extra';
import * as tmp from 'tmp-promise';
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { z } from 'zod';

import {
  PostgresPool,
  execute,
  loadSqlEquiv,
  queryOptionalRow,
  queryRow,
  queryScalar,
  runInTransactionAsync,
} from '@prairielearn/postgres';
import { generatePrefixCsrfToken } from '@prairielearn/signed-token';
import { withResolvers } from '@prairielearn/utils';
import { IdSchema } from '@prairielearn/zod';

import { run as autoFinishExams } from '../cron/autoFinishExams.js';
import {
  deleteAllAssessmentInstancesForAssessment,
  makeAssessmentInstance,
} from '../lib/assessment.js';
import { getAssessmentTrpcUrl } from '../lib/client/url.js';
import { config } from '../lib/config.js';
import {
  type Assessment,
  type Course,
  type GradingJob,
  GradingJobSchema,
  IssueSchema,
  SubmissionSchema,
  type User,
  VariantSchema,
} from '../lib/db-types.js';
import * as externalGrader from '../lib/externalGrader.js';
import * as externalGraderCommon from '../lib/externalGraderCommon.js';
import { ExternalGraderLocal } from '../lib/externalGraderLocal.js';
import * as externalGradingSocket from '../lib/externalGradingSocket.js';
import * as grading from '../lib/grading.js';
import { ensureVariant } from '../lib/question-variant.js';
import * as sqs from '../lib/sqs.js';
import { selectAssessmentInstanceById } from '../models/assessment-instance.js';
import { selectAssessmentByTid } from '../models/assessment.js';
import { selectCourseInstanceById } from '../models/course-instances.js';
import {
  insertCourseInstancePermissions,
  updateCourseInstancePermissionsRole,
} from '../models/course-permissions.js';
import { selectCourseById } from '../models/course.js';
import { generateAndEnrollUsers } from '../models/enrollment.js';
import {
  insertGradingJob,
  selectLatestGradingJobForSubmission,
  selectOptionalGradingJobById,
} from '../models/grading-job.js';
import * as gradingJob from '../models/grading-job.js';
import { selectSubmissionById } from '../models/submission.js';
import {
  selectOptionalUnsavedSubmissionForAssessment,
  selectOptionalUnsavedSubmissionMetadataForAssessment,
  selectUnsavedSubmissionGeneration,
  upsertUnsavedSubmission,
} from '../models/unsaved-submission.js';
import { lockVariant, resetVariantsForInstanceQuestion } from '../models/variant.js';
import * as questionServers from '../question-servers/index.js';
import { createAssessmentTrpcClient } from '../trpc/assessment/client.js';

import * as helperClient from './helperClient.js';
import * as helperDb from './helperDb.js';
import * as helperServer from './helperServer.js';
import { getConfiguredUser, withUser } from './utils/auth.js';
import { withConfig } from './utils/config.js';

const sql = loadSqlEquiv(import.meta.url);
const siteUrl = `http://localhost:${config.serverPort}`;
const courseInstanceId = '1';

describe('Instructor unsaved submission recovery', { concurrent: false }, () => {
  let student: User;
  let teammate: User;
  let editor: User;
  let viewer: User;
  let assessmentId: string;
  let groupAssessment: Assessment;
  let otherAssessmentId: string;
  let assessmentInstanceId: string;
  let otherAssessmentInstanceId: string;
  let instanceQuestionId: string;
  let instanceQuestionUrl: string;
  let variantId: string;
  let correctAnswer: string;

  function createClient(user: User, scopedAssessmentId = assessmentId) {
    return createAssessmentTrpcClient({
      csrfToken: generatePrefixCsrfToken(
        {
          url: getAssessmentTrpcUrl({
            courseInstanceId,
            assessmentId: scopedAssessmentId,
          }),
          authn_user_id: user.id,
        },
        config.secretKey,
      ),
      courseInstanceId,
      assessmentId: scopedAssessmentId,
      urlBase: siteUrl,
    });
  }

  async function seedDraft(user = student, answer = correctAnswer) {
    expect(
      await upsertUnsavedSubmission({
        variant_id: variantId,
        instance_question_id: instanceQuestionId,
        user_id: user.id,
        credit: 25,
        raw_submitted_answer: { c: answer },
        uuid: randomUUID(),
        generation: await selectUnsavedSubmissionGeneration({
          instance_question_id: instanceQuestionId,
          user_id: user.id,
        }),
      }),
    ).toBe(true);
    const id = await queryScalar(
      sql.select_draft_id,
      { instance_question_id: instanceQuestionId, user_id: user.id },
      IdSchema,
    );
    return (await selectOptionalUnsavedSubmissionForAssessment({
      unsaved_submission_id: id,
      assessment_id: assessmentId,
    }))!;
  }

  async function saveRecoveredGradingJob(draft: Awaited<ReturnType<typeof seedDraft>>) {
    const { submission_id } = await grading.saveSubmission(
      {
        variant_id: variantId,
        user_id: student.id,
        auth_user_id: editor.id,
        submitted_answer: { c: correctAnswer },
        credit: 25,
        mode: 'Public',
      },
      draft.variant,
      draft.question,
      await selectCourseById(draft.variant.course_id),
      { draftUserId: student.id },
    );
    return await insertGradingJob({ submission_id, authn_user_id: editor.id });
  }

  async function prepareSaveOnNewVariant(
    draft: Awaited<ReturnType<typeof seedDraft>>,
    course: Course,
  ) {
    await execute(sql.close_variant, { variant_id: variantId });
    const newerVariant = await ensureVariant({
      question_id: null,
      instance_question_id: instanceQuestionId,
      user_id: student.id,
      authn_user_id: student.id,
      course_instance: await selectCourseInstanceById(courseInstanceId),
      variant_course: course,
      question_course: course,
      options: {},
      require_open: true,
      client_fingerprint_id: null,
    });
    expect(newerVariant.id).not.toBe(variantId);
    return () =>
      grading.saveSubmission(
        {
          variant_id: newerVariant.id,
          user_id: student.id,
          auth_user_id: student.id,
          submitted_answer: { c: '23' },
          credit: 100,
          mode: 'Public',
        },
        newerVariant,
        draft.question,
        course,
      );
  }

  function previewUrl(id: string, revision: string, instanceId = assessmentInstanceId) {
    return `${siteUrl}/pl/course_instance/${courseInstanceId}/instructor/assessment_instance/${instanceId}/unsaved_submission/${id}?${new URLSearchParams({ revision })}`;
  }

  function selectLatestSubmission() {
    return queryOptionalRow(
      sql.select_latest_submission,
      { variant_id: variantId },
      SubmissionSchema,
    );
  }

  async function withExternalGrading(
    draft: Awaited<ReturnType<typeof seedDraft>>,
    fn: () => Promise<void>,
  ) {
    const jobRoot = await tmp.dir({ unsafeCleanup: true });
    vi.spyOn(externalGraderCommon, 'getJobDirectory').mockImplementation((id) =>
      path.join(jobRoot.path, `job_${id}`),
    );
    vi.spyOn(sqs, 'getQueueUrl').mockResolvedValue('https://sqs.example.com/recovery');
    try {
      await execute(sql.set_question_external_grading, {
        question_id: draft.question.id,
        grading_method: 'External',
        external_grading_files: [],
        external_grading_image: 'grader-test',
        external_grading_entrypoint: '/grade/tests/original.sh',
        external_grading_environment: { VERSION: 'original' },
      });
      await withConfig(
        {
          externalGradingUseAws: true,
          externalGradingS3Bucket: 'recovery-test',
          features: {
            'unsaved-submissions-ui': true,
            'unsaved-submissions-instructor-promotion': true,
          },
        },
        async () => {
          externalGrader.init();
          await fn();
        },
      );
    } finally {
      vi.restoreAllMocks();
      externalGrader.init();
      await execute(sql.set_question_external_grading, {
        question_id: draft.question.id,
        grading_method: draft.question.grading_method,
        external_grading_files: draft.question.external_grading_files,
        external_grading_image: draft.question.external_grading_image,
        external_grading_entrypoint: draft.question.external_grading_entrypoint,
        external_grading_environment: draft.question.external_grading_environment,
      });
      await jobRoot.cleanup();
    }
  }

  beforeAll(helperServer.before());
  afterAll(helperServer.after);

  beforeAll(async () => {
    student = await getConfiguredUser();
    [teammate, editor, viewer] = await generateAndEnrollUsers({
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

    groupAssessment = await selectAssessmentByTid({
      course_instance_id: courseInstanceId,
      tid: 'exam14-groupWork',
    });
    assessmentId = groupAssessment.id;
    const otherAssessment = await selectAssessmentByTid({
      course_instance_id: courseInstanceId,
      tid: 'hw1-automaticTestSuite',
    });
    otherAssessmentId = otherAssessment.id;
    otherAssessmentInstanceId = await makeAssessmentInstance({
      assessment: otherAssessment,
      user_id: student.id,
      authn_user_id: student.id,
      mode: 'Public',
      time_limit_min: null,
      date: new Date(),
      client_fingerprint_id: null,
    });
    await createClient(student).assessmentGroups.addGroup.mutate({
      groupName: 'RecoveryGroup',
      uids: `${student.uid},${teammate.uid}`,
    });
  });

  beforeEach(async () => {
    await deleteAllAssessmentInstancesForAssessment(assessmentId, student.id);
    assessmentInstanceId = await makeAssessmentInstance({
      assessment: groupAssessment,
      user_id: student.id,
      authn_user_id: student.id,
      mode: 'Public',
      time_limit_min: null,
      date: new Date(),
      client_fingerprint_id: null,
    });
    instanceQuestionId = await queryScalar(
      sql.select_instance_question,
      { assessment_instance_id: assessmentInstanceId },
      IdSchema,
    );
    instanceQuestionUrl = `${siteUrl}/pl/course_instance/${courseInstanceId}/instance_question/${instanceQuestionId}`;
    const page = await helperClient.fetchCheerio(instanceQuestionUrl);
    variantId = page.$('input[name="__variant_id"]').val() as string;
    const variant = await queryRow(sql.select_variant, { variant_id: variantId }, VariantSchema);
    correctAnswer = String(variant.true_answer!.c);
  });

  test('gates previews and promotion while allowing read-only staff previews without saving', async () => {
    const draft = await seedDraft();
    const input = { unsaved_submission_id: draft.unsaved_submission.id, revision: draft.revision };
    await withUser(viewer, async () => {
      await withConfig({ features: { 'unsaved-submissions-ui': false } }, async () => {
        expect((await fetch(previewUrl(input.unsaved_submission_id, input.revision))).status).toBe(
          403,
        );
      });
      await withConfig(
        {
          features: {
            'unsaved-submissions-ui': true,
            'unsaved-submissions-instructor-promotion': true,
          },
        },
        async () => {
          const before = await selectLatestSubmission();
          const variantBefore = await queryRow(
            sql.select_variant,
            { variant_id: variantId },
            VariantSchema,
          );
          const preview = await fetch(previewUrl(input.unsaved_submission_id, input.revision));
          expect(preview.status).toBe(200);
          expect(preview.headers.get('content-type')).toContain('text/html');
          const body = await preview.text();
          expect(body).toContain('<!doctype html>');
          expect(body).toContain(correctAnswer);
          expect(await selectLatestSubmission()).toEqual(before);
          expect(
            await queryRow(sql.select_variant, { variant_id: variantId }, VariantSchema),
          ).toEqual(variantBefore);
          const previewPrefix = body.match(/document\.urlPrefix = '([^']+)'/)![1];
          expect(
            (await fetch(`${siteUrl}${previewPrefix}/clientFilesCourse/data.txt`)).status,
          ).toBe(200);
          expect(
            (await fetch(`${siteUrl}${previewPrefix}x/clientFilesCourse/data.txt`)).status,
          ).toBe(403);
          await expect(
            createClient(viewer).unsavedSubmissions.promote.mutate(input),
          ).rejects.toMatchObject({
            data: { code: 'FORBIDDEN' },
          });
          const viewerPermission = {
            course_id: '1',
            course_instance_id: courseInstanceId,
            user_id: viewer.id,
            authn_user_id: student.id,
          };
          await updateCourseInstancePermissionsRole({
            ...viewerPermission,
            course_instance_role: 'None',
          });
          try {
            // The signed viewer's access applies even when another staff account is active.
            await withUser(editor, async () => {
              expect(
                (await fetch(`${siteUrl}${previewPrefix}/clientFilesCourse/data.txt`)).status,
              ).toBe(403);
            });
          } finally {
            await updateCourseInstancePermissionsRole({
              ...viewerPermission,
              course_instance_role: 'Student Data Viewer',
            });
          }
          await seedDraft(student, 'newer work');
          expect(
            (await fetch(`${siteUrl}${previewPrefix}/clientFilesCourse/data.txt`)).status,
          ).toBe(404);
        },
      );
    });
    await withUser(editor, async () => {
      const freshDraft = await seedDraft();
      const freshInput = {
        unsaved_submission_id: freshDraft.unsaved_submission.id,
        revision: freshDraft.revision,
      };
      await withConfig(
        {
          features: {
            'unsaved-submissions-ui': true,
            'unsaved-submissions-instructor-promotion': false,
          },
        },
        async () => {
          expect(
            (await fetch(previewUrl(freshInput.unsaved_submission_id, freshInput.revision))).status,
          ).toBe(200);
          await expect(
            createClient(editor).unsavedSubmissions.promote.mutate(freshInput),
          ).rejects.toMatchObject({
            data: { code: 'FORBIDDEN' },
          });
        },
      );
      await withConfig(
        {
          features: {
            'unsaved-submissions-ui': false,
            'unsaved-submissions-instructor-promotion': true,
          },
        },
        async () => {
          await expect(
            createClient(editor).unsavedSubmissions.promote.mutate(freshInput),
          ).rejects.toMatchObject({
            data: { code: 'FORBIDDEN' },
          });
        },
      );
    });
  });

  test('keeps reset drafts inspectable without rendering or promoting the invalidated variant', async () => {
    const draft = await seedDraft();
    const input = { unsaved_submission_id: draft.unsaved_submission.id, revision: draft.revision };
    await withConfig(
      {
        features: {
          'unsaved-submissions-ui': true,
          'unsaved-submissions-instructor-promotion': true,
        },
      },
      async () =>
        withUser(editor, async () => {
          const beforeReset = await helperClient.fetchCheerio(
            previewUrl(input.unsaved_submission_id, input.revision),
          );
          const previewPrefix = beforeReset.$.html().match(/document\.urlPrefix = '([^']+)'/)![1];
          await resetVariantsForInstanceQuestion({
            assessment_instance_id: assessmentInstanceId,
            unsafe_instance_question_id: instanceQuestionId,
            authn_user_id: editor.id,
          });
          const invalidatedVariant = await queryRow(
            sql.select_variant,
            { variant_id: variantId },
            VariantSchema,
          );
          expect(invalidatedVariant.broken_at).not.toBeNull();
          expect(
            await selectOptionalUnsavedSubmissionMetadataForAssessment({
              unsaved_submission_id: input.unsaved_submission_id,
              assessment_id: assessmentId,
            }),
          ).toMatchObject({ variant_invalidated: true });
          const preview = await helperClient.fetchCheerio(
            previewUrl(input.unsaved_submission_id, input.revision),
          );
          expect(preview.status).toBe(200);
          expect(JSON.parse(preview.$('pre code').text())).toEqual(
            draft.unsaved_submission.raw_submitted_answer,
          );
          expect(
            (await fetch(`${siteUrl}${previewPrefix}/clientFilesCourse/data.txt`)).status,
          ).toBe(404);
          await expect(
            createClient(editor).unsavedSubmissions.promote.mutate(input),
          ).rejects.toMatchObject({
            data: { code: 'BAD_REQUEST' },
          });
          expect(await selectLatestSubmission()).toBeNull();
          expect(
            await queryRow(sql.select_variant, { variant_id: variantId }, VariantSchema),
          ).toEqual(invalidatedVariant);
          expect(
            await selectOptionalUnsavedSubmissionForAssessment({
              unsaved_submission_id: input.unsaved_submission_id,
              assessment_id: assessmentId,
            }),
          ).toMatchObject({
            unsaved_submission: draft.unsaved_submission,
            variant: invalidatedVariant,
            revision: draft.revision,
          });
        }),
    );
  });

  test('does not expose or promote drafts from another assessment or a student account', async () => {
    const draft = await seedDraft();
    const input = { unsaved_submission_id: draft.unsaved_submission.id, revision: draft.revision };
    await withConfig(
      {
        features: {
          'unsaved-submissions-ui': true,
          'unsaved-submissions-instructor-promotion': true,
        },
      },
      async () => {
        await withUser(editor, async () => {
          await expect(
            createClient(editor, otherAssessmentId).unsavedSubmissions.promote.mutate(input),
          ).rejects.toMatchObject({ data: { code: 'NOT_FOUND' } });
          expect(
            (
              await fetch(
                previewUrl(input.unsaved_submission_id, input.revision, otherAssessmentInstanceId),
              )
            ).status,
          ).toBe(404);
        });
        await withUser(teammate, async () => {
          expect(
            (await fetch(previewUrl(input.unsaved_submission_id, input.revision))).status,
          ).toBe(403);
          await expect(
            createClient(teammate).unsavedSubmissions.promote.mutate(input),
          ).rejects.toMatchObject({
            data: { code: 'FORBIDDEN' },
          });
        });
      },
    );
  });

  test('reports a fatal promotion parse while retaining the draft and diagnostic records', async () => {
    const initialDraft = await seedDraft();
    const { submission_id: acceptedSubmissionId } = await grading.saveSubmission(
      {
        variant_id: variantId,
        user_id: student.id,
        auth_user_id: editor.id,
        submitted_answer: { c: correctAnswer },
        credit: 25,
        mode: 'Public',
      },
      initialDraft.variant,
      initialDraft.question,
      await selectCourseById(initialDraft.variant.course_id),
      { draftUserId: student.id },
    );
    const acceptedJob = await insertGradingJob({
      submission_id: acceptedSubmissionId,
      authn_user_id: editor.id,
    });
    const draft = await seedDraft(student, '-1');
    const questionModule = questionServers.getModule('Freeform');
    const originalParse = questionModule.parse;
    const issue = Object.assign(new Error('Fatal instructor recovery parsing issue'), {
      fatal: true,
    });
    const parse = vi.spyOn(questionModule, 'parse').mockImplementationOnce(async (...args) => {
      const result = await originalParse(...args);
      result.courseIssues.push(issue);
      return result;
    });
    try {
      await withConfig(
        {
          features: {
            'unsaved-submissions-ui': true,
            'unsaved-submissions-instructor-promotion': true,
          },
        },
        async () =>
          withUser(editor, async () => {
            await expect(
              createClient(editor).unsavedSubmissions.promote.mutate({
                unsaved_submission_id: draft.unsaved_submission.id,
                revision: draft.revision,
              }),
            ).rejects.toMatchObject({
              data: { code: 'BAD_REQUEST' },
              message: expect.stringContaining('The draft has been kept.'),
            });
          }),
      );
    } finally {
      parse.mockRestore();
    }
    expect(
      await selectOptionalUnsavedSubmissionForAssessment({
        unsaved_submission_id: draft.unsaved_submission.id,
        assessment_id: assessmentId,
      }),
    ).toMatchObject({ unsaved_submission: draft.unsaved_submission });
    const submission = (await selectLatestSubmission())!;
    expect(submission).toMatchObject({
      broken: true,
      gradable: false,
      raw_submitted_answer: draft.unsaved_submission.raw_submitted_answer,
      grading_requested_at: null,
    });
    expect(
      await queryRow(
        sql.select_issue_author,
        { variant_id: variantId, instructor_message: issue.toString() },
        IssueSchema.pick({ user_id: true, authn_user_id: true }),
      ),
    ).toEqual({ user_id: student.id, authn_user_id: editor.id });
    expect(
      await queryRow(
        sql.select_recovery_retry_state,
        { submission_id: submission.id },
        z.object({ grading_job_count: z.number(), question_status: z.string() }),
      ),
    ).toMatchObject({ grading_job_count: 0, question_status: 'grading' });
    expect(await selectOptionalGradingJobById(acceptedJob.id)).toMatchObject({
      grading_request_canceled_at: null,
    });
    expect(await selectSubmissionById({ submission_id: acceptedSubmissionId })).toMatchObject({
      grading_requested_at: acceptedJob.grading_requested_at,
    });
    const page = await helperClient.fetchCheerio(instanceQuestionUrl);
    expect(page.$('input[name="c"]').val()).toBe(correctAnswer);
    expect(page.$(`#submission-${submission.id} .js-submission-body`).text()).toContain(
      'Broken submission due to error in question code',
    );
    await autoFinishExams();
    expect((await selectLatestGradingJobForSubmission(acceptedSubmissionId)).id).toBe(
      acceptedJob.id,
    );
    expect(await selectSubmissionById({ submission_id: acceptedSubmissionId })).toMatchObject({
      score: 1,
    });
    expect((await selectAssessmentInstanceById(assessmentInstanceId)).score_perc).toBe(25);
  });

  test.each([false, true])(
    'promotes a closed attempt (correct: %s) without reopening it, preserving credit and other group drafts',
    async (correct) => {
      const answer = correct ? correctAnswer : '-1';
      const draft = await seedDraft(student, answer);
      const otherDraft = await seedDraft(teammate, 'unfinished');
      await execute(sql.set_open, { variant_id: variantId, open: false });
      await withConfig(
        {
          features: {
            'unsaved-submissions-collection': false,
            'unsaved-submissions-ui': true,
            'unsaved-submissions-instructor-promotion': true,
          },
        },
        async () => {
          await withUser(editor, async () => {
            const { submission_id } = await createClient(editor).unsavedSubmissions.promote.mutate({
              unsaved_submission_id: draft.unsaved_submission.id,
              revision: draft.revision,
            });
            const submission = await selectLatestSubmission();
            expect(submission).toMatchObject({
              id: submission_id,
              variant_id: variantId,
              auth_user_id: editor.id,
              recovered_from_user_id: student.id,
              credit: 25,
              raw_submitted_answer: { c: answer },
              submitted_answer: { c: Number(answer) },
              score: correct ? 1 : 0,
            });
            expect(submission!.graded_at).not.toBeNull();
            expect(
              await queryScalar(
                sql.select_question_auto_points,
                { instance_question_id: instanceQuestionId },
                z.number(),
              ),
            ).toBe(correct ? 10 : 0);
            expect((await selectAssessmentInstanceById(assessmentInstanceId)).score_perc).toBe(
              correct ? 25 : 0,
            );
          });
        },
      );
      expect(
        await selectOptionalUnsavedSubmissionForAssessment({
          unsaved_submission_id: draft.unsaved_submission.id,
          assessment_id: assessmentId,
        }),
      ).toBeNull();
      expect(
        await selectOptionalUnsavedSubmissionForAssessment({
          unsaved_submission_id: otherDraft.unsaved_submission.id,
          assessment_id: assessmentId,
        }),
      ).toMatchObject({
        unsaved_submission: { user_id: teammate.id, raw_submitted_answer: { c: 'unfinished' } },
      });
      expect(
        await queryRow(
          sql.select_open,
          { variant_id: variantId },
          z.object({
            assessment_open: z.boolean(),
            question_open: z.boolean(),
            variant_open: z.boolean(),
          }),
        ),
      ).toEqual({ assessment_open: false, question_open: false, variant_open: false });
    },
  );

  test.each([false, true])(
    'attributes recovery grading issues to the student and instructor (retry: %s)',
    async (retry) => {
      const draft = await seedDraft();
      const questionModule = questionServers.getModule('Freeform');
      const originalGrade = questionModule.grade;
      const issue = new Error('Recovered submission grading issue');
      const grade = vi.spyOn(questionModule, 'grade').mockImplementationOnce(async (...args) => {
        const result = await originalGrade(...args);
        result.courseIssues.push(issue);
        return result;
      });
      const startGrading = vi.spyOn(grading, 'gradeVariant');
      if (retry) startGrading.mockRejectedValueOnce(new Error('Interrupted before grading'));
      try {
        await withConfig(
          {
            features: {
              'unsaved-submissions-ui': true,
              'unsaved-submissions-instructor-promotion': true,
            },
          },
          async () =>
            withUser(editor, async () => {
              const promotion = createClient(editor).unsavedSubmissions.promote.mutate({
                unsaved_submission_id: draft.unsaved_submission.id,
                revision: draft.revision,
              });
              const [result] = await Promise.allSettled([promotion]);
              expect(result.status).toBe(retry ? 'rejected' : 'fulfilled');
            }),
        );
        if (retry) await autoFinishExams();
        expect(
          await queryRow(
            sql.select_issue_author,
            { variant_id: variantId, instructor_message: issue.toString() },
            IssueSchema.pick({ user_id: true, authn_user_id: true }),
          ),
        ).toEqual({ user_id: student.id, authn_user_id: editor.id });
      } finally {
        grade.mockRestore();
        startGrading.mockRestore();
      }
    },
  );

  test.each(['before job creation', 'during internal grading', 'with a committed job'] as const)(
    'resumes a recovery interrupted %s without duplicating its submission or score',
    async (interruption) => {
      const draft = await seedDraft();
      await execute(sql.set_open, { variant_id: variantId, open: false });
      const startGrading =
        interruption === 'during internal grading'
          ? vi
              .spyOn(questionServers.getModule('Freeform'), 'grade')
              .mockRejectedValueOnce(new Error('Interrupted during grading'))
          : vi
              .spyOn(grading, 'gradeVariant')
              .mockRejectedValueOnce(new Error('Interrupted before grading'));
      try {
        await withConfig(
          {
            features: {
              'unsaved-submissions-ui': true,
              'unsaved-submissions-instructor-promotion': true,
            },
          },
          async () =>
            withUser(editor, async () => {
              await expect(
                createClient(editor).unsavedSubmissions.promote.mutate({
                  unsaved_submission_id: draft.unsaved_submission.id,
                  revision: draft.revision,
                }),
              ).rejects.toMatchObject({ data: { code: 'INTERNAL_SERVER_ERROR' } });
            }),
        );
      } finally {
        startGrading.mockRestore();
      }
      const saved = (await selectLatestSubmission())!;
      expect(saved).toMatchObject({
        score: null,
        grading_requested_at: null,
        recovered_from_user_id: student.id,
      });
      expect((await selectAssessmentInstanceById(assessmentInstanceId)).grading_needed).toBe(false);
      expect(
        await selectOptionalUnsavedSubmissionForAssessment({
          unsaved_submission_id: draft.unsaved_submission.id,
          assessment_id: assessmentId,
        }),
      ).toBeNull();

      if (interruption === 'with a committed job') {
        await insertGradingJob({ submission_id: saved.id, authn_user_id: editor.id });
      }
      expect((await selectLatestSubmission())!.grading_requested_at !== null).toBe(
        interruption === 'with a committed job',
      );

      await withConfig(
        {
          features: {
            'unsaved-submissions-ui': false,
            'unsaved-submissions-instructor-promotion': false,
          },
        },
        async () => {
          await autoFinishExams();
          await autoFinishExams();
        },
      );
      expect(await selectLatestSubmission()).toMatchObject({
        id: saved.id,
        score: 1,
        credit: 25,
        auth_user_id: editor.id,
        recovered_from_user_id: student.id,
      });
      expect((await selectAssessmentInstanceById(assessmentInstanceId)).score_perc).toBe(25);
      expect(
        await queryRow(
          sql.select_recovery_grading_counts,
          { submission_id: saved.id },
          z.object({
            grading_job_count: z.number(),
            auth_user_id: IdSchema,
            number_attempts: z.number(),
          }),
        ),
      ).toEqual({ grading_job_count: 1, auth_user_id: editor.id, number_attempts: 1 });
    },
  );

  test('resumes an interrupted local grading job once, even with overlapping retries', async () => {
    const draft = await seedDraft();
    await withExternalGrading(draft, async () => {
      await withConfig({ externalGradingUseAws: false }, async () => {
        externalGrader.init();
        const job = await saveRecoveredGradingJob(draft);
        // A process that stopped before saving its result left these timestamps behind.
        await execute(sql.mark_local_grading_job_started, { grading_job_id: job.id });
        const request = new EventEmitter();
        const dispatch = vi
          .spyOn(ExternalGraderLocal.prototype, 'handleGradingRequest')
          .mockImplementation(() => {
            throw new Error('Grading job already running');
          })
          .mockReturnValueOnce(request);
        let retryReturned = false;
        const retry = autoFinishExams().then(() => {
          retryReturned = true;
        });
        try {
          await expect.poll(() => dispatch.mock.calls.map(([job]) => job.id)).toEqual([job.id]);
          request.emit('submit');
          await expect.poll(() => retryReturned).toBe(true);
          await autoFinishExams();
          expect(dispatch).toHaveBeenCalledOnce();
        } finally {
          request.emit('results', {
            gradingId: job.id,
            grading: { score: 1, feedback: { succeeded: true } },
          });
          await retry;
        }
        await expect
          .poll(() => selectSubmissionById({ submission_id: job.submission_id }))
          .toMatchObject({ score: 1 });
        expect(
          await queryRow(
            sql.select_recovery_grading_counts,
            { submission_id: job.submission_id },
            z.object({ grading_job_count: z.number(), number_attempts: z.number() }),
          ),
        ).toEqual({ grading_job_count: 1, number_attempts: 1 });
      });
    });
  });

  test('waits for a local error result before rejecting after a late submit', async () => {
    const draft = await seedDraft();
    await withExternalGrading(draft, async () => {
      const job = await saveRecoveredGradingJob(draft);
      await withConfig({ externalGradingUseAws: false }, async () => {
        externalGrader.init();
        const request = new EventEmitter();
        const dispatched = withResolvers<undefined>();
        vi.spyOn(ExternalGraderLocal.prototype, 'handleGradingRequest').mockImplementation(() => {
          dispatched.resolve(undefined);
          return request;
        });
        const writingResult = withResolvers<undefined>();
        const releaseResult = withResolvers<undefined>();
        const statusUpdated = vi.spyOn(externalGradingSocket, 'gradingJobStatusUpdated');
        const updateGradingJobAfterGrading = gradingJob.updateGradingJobAfterGrading;
        vi.spyOn(gradingJob, 'updateGradingJobAfterGrading').mockImplementationOnce(
          async (args) => {
            writingResult.resolve(undefined);
            await releaseResult.promise;
            return await updateGradingJobAfterGrading(args);
          },
        );

        let settled = false;
        const dispatch = externalGrader.beginGradingJob(job.id).finally(() => {
          settled = true;
        });
        const error = new Error('Local grading failed before submission');
        const failure = dispatch.catch((err: unknown) => err);
        try {
          await dispatched.promise;
          request.emit('error', error);
          await writingResult.promise;
          request.emit('submit');
          await expect.poll(() => statusUpdated.mock.calls.length).toBeGreaterThan(0);
          await statusUpdated.mock.results[0].value;
          await setImmediate();
          expect(settled).toBe(false);
        } finally {
          releaseResult.resolve(undefined);
          await expect
            .poll(() => selectOptionalGradingJobById(job.id))
            .toMatchObject({
              gradable: false,
              graded_at: expect.any(Date),
            });
          expect(await failure).toBe(error);
        }
      });
    });
  });

  test('finishes a recovered grading job when a configured file is missing', async () => {
    const draft = await seedDraft();
    await withExternalGrading(draft, async () => {
      await execute(sql.set_question_external_grading, {
        question_id: draft.question.id,
        grading_method: 'External',
        external_grading_files: ['missing-grader-file.py'],
        external_grading_image: 'grader-test',
        external_grading_entrypoint: '/grade/tests/original.sh',
        external_grading_environment: { VERSION: 'original' },
      });
      const send = vi.spyOn(SQSClient.prototype, 'send');
      await withUser(editor, async () => {
        await expect(
          createClient(editor).unsavedSubmissions.promote.mutate({
            unsaved_submission_id: draft.unsaved_submission.id,
            revision: draft.revision,
          }),
        ).rejects.toMatchObject({ data: { code: 'INTERNAL_SERVER_ERROR' } });
      });
      const saved = (await selectLatestSubmission())!;
      expect(saved).toMatchObject({
        gradable: false,
        graded_at: expect.any(Date),
        raw_submitted_answer: { c: correctAnswer },
      });
      const job = await selectLatestGradingJobForSubmission(saved.id);
      expect(await selectOptionalGradingJobById(job.id)).toMatchObject({
        gradable: false,
        graded_at: expect.any(Date),
        feedback: { message: expect.stringContaining('missing-grader-file.py') },
      });
      await autoFinishExams();
      expect((await selectLatestGradingJobForSubmission(saved.id)).id).toBe(job.id);
      expect(send).not.toHaveBeenCalled();
    });
  });

  test('retries a transient preparation failure without replacing its grading job', async () => {
    const draft = await seedDraft();
    await withExternalGrading(draft, async () => {
      vi.spyOn(fs, 'copy').mockRejectedValueOnce(
        Object.assign(new Error('Temporary filesystem failure'), { code: 'EIO' }),
      );
      const upload = vi
        .spyOn(S3.prototype, 'send')
        .mockImplementation(async () => ({ $metadata: {}, ETag: 'test' }));
      const send = vi
        .spyOn(SQSClient.prototype, 'send')
        .mockImplementation(async () => ({ $metadata: {} }));
      await withUser(editor, async () => {
        await expect(
          createClient(editor).unsavedSubmissions.promote.mutate({
            unsaved_submission_id: draft.unsaved_submission.id,
            revision: draft.revision,
          }),
        ).rejects.toMatchObject({ data: { code: 'INTERNAL_SERVER_ERROR' } });
      });
      const saved = (await selectLatestSubmission())!;
      const job = await selectLatestGradingJobForSubmission(saved.id);
      expect(job).toMatchObject({ graded_at: null, grading_submitted_at: null });
      expect(send).not.toHaveBeenCalled();

      await autoFinishExams();
      expect(await selectLatestGradingJobForSubmission(saved.id)).toMatchObject({
        id: job.id,
        graded_at: null,
        grading_submitted_at: expect.any(Date),
      });
      expect(
        upload.mock.calls.filter(
          ([command]) =>
            command instanceof PutObjectCommand && command.input.Key?.endsWith('/job.tar.gz'),
        ),
      ).toHaveLength(1);
      expect(send).toHaveBeenCalledOnce();
    });
  });

  test('reuses prepared inputs and queue settings after an uncertain send and course sync', async () => {
    const draft = await seedDraft();
    await withExternalGrading(draft, async () => {
      const observer = new PostgresPool();
      await observer.initAsync(
        {
          database: helperDb.getDatabaseNameForCurrentWorker(),
          user: 'postgres',
          host: 'localhost',
        },
        (err) => {
          throw err;
        },
      );
      let storedRequest = '';
      const upload = vi.spyOn(S3.prototype, 'send').mockImplementation(async (command) => {
        if (command instanceof PutObjectCommand && command.input.Key?.endsWith('/request.json')) {
          storedRequest = String(command.input.Body);
        }
        if (command instanceof GetObjectCommand) {
          return { $metadata: {}, Body: { transformToString: async () => storedRequest } };
        }
        return { $metadata: {}, ETag: 'test' };
      });
      let preparedLocation: Pick<GradingJob, 's3_bucket' | 's3_root_key'> | undefined;
      let requestAtPublication: string | undefined;
      const send = vi
        .spyOn(SQSClient.prototype, 'send')
        .mockImplementationOnce(async () => {
          const saved = (await selectLatestSubmission())!;
          const job = await selectLatestGradingJobForSubmission(saved.id);
          preparedLocation = await observer.queryRow(
            sql.select_external_grading_location,
            { grading_job_id: job.id },
            GradingJobSchema.pick({ s3_bucket: true, s3_root_key: true }),
          );
          requestAtPublication = storedRequest;
          throw new Error('Interrupted while publishing');
        })
        .mockImplementation(async () => ({ $metadata: {} }));
      try {
        await withUser(editor, async () => {
          await expect(
            createClient(editor).unsavedSubmissions.promote.mutate({
              unsaved_submission_id: draft.unsaved_submission.id,
              revision: draft.revision,
            }),
          ).rejects.toMatchObject({ data: { code: 'INTERNAL_SERVER_ERROR' } });
        });
        const saved = (await selectLatestSubmission())!;
        expect(saved.grading_requested_at).not.toBeNull();
        const job = await selectLatestGradingJobForSubmission(saved.id);
        expect(preparedLocation).toEqual({
          s3_bucket: 'recovery-test',
          s3_root_key: `job_${job.id}`,
        });
        expect(requestAtPublication).toBe(storedRequest);
        expect(JSON.parse(storedRequest)).toMatchObject({
          image: 'grader-test',
          entrypoint: '/grade/tests/original.sh',
          environment: { VERSION: 'original' },
        });
        expect(job).toMatchObject({ graded_at: null, grading_submitted_at: null });
        const gradingJobId = job.id;
        await execute(sql.set_question_external_grading, {
          question_id: draft.question.id,
          grading_method: 'External',
          external_grading_files: [],
          external_grading_image: 'grader-after-sync',
          external_grading_entrypoint: '/grade/tests/after-sync.sh',
          external_grading_environment: { VERSION: 'after-sync' },
        });
        await autoFinishExams();
        await autoFinishExams();
        expect(
          upload.mock.calls.filter(
            ([command]) =>
              command instanceof PutObjectCommand &&
              command.input.Key === `job_${job.id}/job.tar.gz`,
          ),
        ).toHaveLength(1);
        expect(send).toHaveBeenCalledTimes(2);
        expect(send.mock.calls[0][0]).toMatchObject({ input: { MessageBody: storedRequest } });
        expect(send.mock.calls[1][0]).toMatchObject({ input: { MessageBody: storedRequest } });
        expect(await selectLatestGradingJobForSubmission(saved.id)).toMatchObject({
          id: gradingJobId,
          grading_submitted_at: expect.any(Date),
        });
        expect(await selectLatestSubmission()).toMatchObject({ id: saved.id, score: null });
        const before = await queryScalar(
          sql.select_external_grading_duration,
          { course_instance_id: courseInstanceId },
          z.number(),
        );
        const result = {
          gradingId: gradingJobId,
          grading: {
            score: 1,
            receivedTime: '2026-01-01T12:00:00Z',
            startTime: '2026-01-01T12:00:00Z',
            endTime: '2026-01-01T12:00:10Z',
            feedback: { succeeded: true, results: { succeeded: true, gradable: true } },
          },
        };
        await Promise.all([
          externalGrader.processGradingResult(structuredClone(result)),
          externalGrader.processGradingResult(structuredClone(result)),
        ]);
        expect(await selectLatestSubmission()).toMatchObject({ id: saved.id, score: 1 });
        expect(
          await queryScalar(
            sql.select_external_grading_duration,
            { course_instance_id: courseInstanceId },
            z.number(),
          ),
        ).toBe(before + 10);
        expect(
          await queryRow(
            sql.select_recovery_grading_counts,
            { submission_id: saved.id },
            z.object({
              grading_job_count: z.number(),
              auth_user_id: IdSchema,
              number_attempts: z.number(),
            }),
          ),
        ).toEqual({ grading_job_count: 1, auth_user_id: editor.id, number_attempts: 1 });
      } finally {
        await observer.closeAsync();
      }
    });
  });

  test('does not retry a recovery superseded by a student Save on another variant', async () => {
    const draft = await seedDraft();
    const course = await selectCourseById(draft.variant.course_id);
    const { submission_id } = await grading.saveSubmission(
      {
        variant_id: variantId,
        user_id: editor.id,
        auth_user_id: editor.id,
        submitted_answer: { c: correctAnswer },
        credit: 25,
        mode: 'Public',
      },
      draft.variant,
      draft.question,
      course,
      { draftUserId: student.id },
    );
    const save = await prepareSaveOnNewVariant(draft, course);
    await save();
    const selectRetryState = () =>
      queryRow(
        sql.select_recovery_retry_state,
        { submission_id },
        z.object({ grading_job_count: z.number(), question_status: z.string() }),
      );
    const before = await selectRetryState();
    expect(before).toEqual({ grading_job_count: 0, question_status: 'saved' });
    await grading.gradeVariant({
      variant: draft.variant,
      check_submission_id: submission_id,
      question: draft.question,
      variant_course: course,
      user_id: editor.id,
      authn_user_id: editor.id,
      ignoreGradeRateLimit: true,
      ignoreRealTimeGradingDisabled: true,
    });
    expect(await selectRetryState()).toEqual(before);
    await autoFinishExams();
    await autoFinishExams();
    expect(await selectRetryState()).toEqual(before);
  });

  test('a student Save on another variant cancels a concurrent recovered grading result', async () => {
    const draft = await seedDraft();
    await withExternalGrading(draft, async () => {
      const job = await saveRecoveredGradingJob(draft);
      const save = await prepareSaveOnNewVariant(
        draft,
        await selectCourseById(draft.variant.course_id),
      );

      // Start the result on its own connection while the student's Save is still uncommitted.
      const saved = withResolvers<undefined>();
      const result = saved.promise.then(() =>
        externalGrader.processGradingResult({
          gradingId: job.id,
          grading: { score: 1, feedback: { succeeded: true } },
        }),
      );
      const waitingForLock = saved.promise.then(async () => {
        await expect
          .poll(
            () =>
              queryScalar(
                sql.count_waiting_assessment_locks,
                { query_pattern: '%lock_assessment_instance AS%' },
                z.number(),
              ),
            { timeout: 10_000 },
          )
          .toBe(1);
      });
      const [submission] = await Promise.all([
        runInTransactionAsync(async () => {
          const submission = await save();
          saved.resolve(undefined);
          await waitingForLock;
          return submission;
        }),
        result,
      ]);

      expect(await selectOptionalGradingJobById(job.id)).toMatchObject({
        grading_request_canceled_by: student.id,
        grading_request_canceled_at: expect.any(Date),
        graded_at: null,
      });
      expect(await selectSubmissionById({ submission_id: submission.submission_id })).toMatchObject(
        {
          raw_submitted_answer: { c: '23' },
          score: null,
        },
      );
    });
  });

  test('rejects promotion and preview after the selected draft changes', async () => {
    const draft = await seedDraft();
    const replacement = await seedDraft(student, '23');
    expect(replacement.revision).not.toBe(draft.revision);
    const before = await selectLatestSubmission();
    await withConfig(
      {
        features: {
          'unsaved-submissions-ui': true,
          'unsaved-submissions-instructor-promotion': true,
        },
      },
      async () => {
        await withUser(editor, async () => {
          expect(
            (await fetch(previewUrl(draft.unsaved_submission.id, draft.revision))).status,
          ).toBe(409);
          await expect(
            createClient(editor).unsavedSubmissions.promote.mutate({
              unsaved_submission_id: draft.unsaved_submission.id,
              revision: draft.revision,
            }),
          ).rejects.toMatchObject({ data: { code: 'CONFLICT' } });
        });
      },
    );
    expect(await selectLatestSubmission()).toEqual(before);
    expect(
      await selectOptionalUnsavedSubmissionForAssessment({
        unsaved_submission_id: draft.unsaved_submission.id,
        assessment_id: assessmentId,
      }),
    ).toMatchObject({
      revision: replacement.revision,
      unsaved_submission: { raw_submitted_answer: { c: '23' } },
    });
  });

  test('does not promote an older draft after an earlier queued student Save', async () => {
    await withConfig(
      {
        features: {
          'unsaved-submissions-collection': true,
          'unsaved-submissions-ui': true,
          'unsaved-submissions-instructor-promotion': true,
        },
      },
      async () => {
        const draft = await seedDraft();
        const page = await helperClient.fetchCheerio(instanceQuestionUrl);
        const csrfToken = page.$('form.question-form input[name="__csrf_token"]').attr('value')!;
        const cookie = page.headers
          .getSetCookie()
          .map((value) => value.split(';')[0])
          .join('; ');
        const locked = withResolvers<undefined>();
        const release = withResolvers<undefined>();
        const holder = runInTransactionAsync(async () => {
          await lockVariant({ variant_id: variantId });
          locked.resolve(undefined);
          await release.promise;
        });
        const pending: Promise<unknown>[] = [holder];
        let saved!: Promise<unknown>;
        let promoted!: Promise<unknown>;
        const waiting = (queryPattern: string) =>
          queryScalar(
            sql.count_waiting_assessment_locks,
            { query_pattern: queryPattern },
            z.number(),
          );
        try {
          await Promise.race([locked.promise, holder]);
          saved = fetch(instanceQuestionUrl, {
            method: 'POST',
            headers: { cookie },
            body: new URLSearchParams({
              __variant_id: variantId,
              __action: 'save',
              __csrf_token: csrfToken,
              c: '23',
            }),
          }).then(
            (response) => ({ response }),
            (error: unknown) => ({ error }),
          );
          pending.push(saved);
          await expect
            .poll(() => waiting('%lock_assessment_instance AS%'), { timeout: 10_000 })
            .toBe(1);
          await withUser(editor, async () => {
            promoted = createClient(editor)
              .unsavedSubmissions.promote.mutate({
                unsaved_submission_id: draft.unsaved_submission.id,
                revision: draft.revision,
              })
              .then(
                (result) => ({ result }),
                (error: unknown) => ({ error }),
              );
            pending.push(promoted);
            await expect.poll(() => waiting('%assessment_instances%'), { timeout: 10_000 }).toBe(2);
          });
        } finally {
          release.resolve(undefined);
          await Promise.allSettled(pending);
        }
        expect(await saved).toMatchObject({ response: { status: 200 } });
        expect(await selectLatestSubmission()).toMatchObject({ raw_submitted_answer: { c: '23' } });
        expect(await promoted).toMatchObject({ error: { data: { code: 'NOT_FOUND' } } });
      },
    );
  });
});
