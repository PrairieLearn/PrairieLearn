import { randomUUID } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';

import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { z } from 'zod';

import * as sqldb from '@prairielearn/postgres';
import { withResolvers } from '@prairielearn/utils';
import { IdSchema } from '@prairielearn/zod';

import * as autoFinishExams from '../cron/autoFinishExams.js';
import { makeAssessmentInstance } from '../lib/assessment.js';
import { EXAM_GRACE_FINALIZATION_DELAY_MS } from '../lib/client/exam-grace.js';
import { config } from '../lib/config.js';
import { beginExamGraceSave } from '../lib/exam-grace.js';
import { features } from '../lib/features/index.js';
import { ensureVariant } from '../lib/question-variant.js';
import {
  deleteAssessmentInstanceGraceSave,
  insertAssessmentInstanceGraceSave,
} from '../models/assessment-instance-grace-save.js';
import { selectAssessmentInstanceById } from '../models/assessment-instance.js';
import { selectAssessmentByTid } from '../models/assessment.js';
import { selectCourseInstanceById } from '../models/course-instances.js';
import { selectCourseById } from '../models/course.js';
import { generateAndEnrollUsers } from '../models/enrollment.js';
import { selectQuestionByQid } from '../models/question.js';

import { exam1AutomaticTestSuite, withPTReservation } from './helperExam.js';
import * as helperServer from './helperServer.js';
import { withConfig } from './utils/config.js';

const sql = sqldb.loadSqlEquiv(import.meta.url);

async function createIdleExam(deadline: Date | null, prairieTest = false) {
  const courseInstance = await selectCourseInstanceById('1');
  const course = await selectCourseById(courseInstance.course_id);
  const [user] = await generateAndEnrollUsers({
    count: 1,
    course_instance_id: courseInstance.id,
  });
  const assessment = await selectAssessmentByTid({
    course_instance_id: courseInstance.id,
    tid: prairieTest ? 'exam1-automaticTestSuite' : 'exam21-afterCompleteTimeLimit',
  });
  const assessmentInstanceId = await makeAssessmentInstance({
    assessment,
    user_id: user.id,
    authn_user_id: user.id,
    mode: prairieTest ? 'Exam' : 'Public',
    time_limit_min: prairieTest ? null : 1,
    date: new Date(),
    client_fingerprint_id: null,
  });
  const instanceQuestionId = await sqldb.queryScalar(
    sql.select_instance_question,
    { assessment_instance_id: assessmentInstanceId },
    IdSchema,
  );
  const question = await selectQuestionByQid({ course_id: course.id, qid: 'addNumbers' });
  const variant = await ensureVariant({
    question_id: question.id,
    instance_question_id: instanceQuestionId,
    user_id: user.id,
    authn_user_id: user.id,
    course_instance: courseInstance,
    variant_course: course,
    question_course: course,
    options: {},
    require_open: true,
    client_fingerprint_id: null,
  });
  const idleAt = Date.now() - (config.autoFinishAgeMins + 1) * 60_000;
  await sqldb.execute(sql.make_exam_idle, {
    assessment_instance_id: assessmentInstanceId,
    date: new Date(idleAt - 60_000),
    modified_at: new Date(idleAt),
    date_limit: deadline,
  });
  return { assessment, assessmentInstanceId, user, variant };
}

describe('Auto-finish exams', () => {
  beforeAll(helperServer.before());
  afterAll(helperServer.after);

  test('defers an idle exam selected before a grace admission commits', async () => {
    await withConfig({ features: { 'exam-grace-period': true } }, async () => {
      const deadline = new Date(Date.now() - EXAM_GRACE_FINALIZATION_DELAY_MS - 1_000);
      const { assessmentInstanceId, user, variant } = await createIdleExam(deadline);

      const locked = withResolvers<number>();
      const insert = withResolvers<undefined>();
      const admissionId = randomUUID();
      const admission = sqldb.runInTransactionAsync(async () => {
        const backendPid = await sqldb.queryScalar(
          sql.lock_assessment_instance,
          { assessment_instance_id: assessmentInstanceId },
          z.number(),
        );
        locked.resolve(backendPid);
        await insert.promise;
        await insertAssessmentInstanceGraceSave({
          id: admissionId,
          assessment_instance_id: assessmentInstanceId,
          variant_id: variant.id,
          user_id: user.id,
          deadline,
          expires_at: new Date(Date.now() + 60_000),
          credit: 100,
          mode: 'Public',
        });
      });
      const backendPid = await locked.promise;
      const finishing = autoFinishExams.run();
      try {
        // Admission commits only after the cron has selected the exam and reached its lock.
        let blocked = false;
        for (let attempt = 0; attempt < 200; attempt++) {
          blocked = await sqldb.queryScalar(
            sql.cron_waiting_on_admission,
            { backend_pid: backendPid },
            z.boolean(),
          );
          if (blocked) break;
          await setTimeout(25);
        }
        expect(blocked).toBe(true);
      } finally {
        insert.resolve(undefined);
        await admission;
        await finishing;
      }
      expect((await selectAssessmentInstanceById(assessmentInstanceId)).open).toBe(true);

      await sqldb.execute(sql.expire_admission, { admission_id: admissionId });
      await autoFinishExams.run();
      expect((await selectAssessmentInstanceById(assessmentInstanceId)).open).toBe(false);
    });
  });

  test('preserves the first save opportunity for an enabled student and bounds the wait', async () => {
    await withConfig({ features: { 'exam-grace-period': false } }, async () => {
      const deadline = new Date(Date.now() - 1_000);
      const disabledExam = await createIdleExam(deadline);
      await autoFinishExams.run();
      expect((await selectAssessmentInstanceById(disabledExam.assessmentInstanceId)).open).toBe(
        false,
      );

      const { assessment, assessmentInstanceId, user, variant } = await createIdleExam(deadline);
      await features.enable('exam-grace-period', { user_id: user.id });
      try {
        await autoFinishExams.run();
        const assessmentInstance = await selectAssessmentInstanceById(assessmentInstanceId);
        expect(assessmentInstance.open).toBe(true);
        const admission = await beginExamGraceSave({
          context: {
            assessment,
            assessmentInstance,
            issuedAt: new Date(deadline.getTime() - 1_000),
            deadline,
            source: 'assessment',
            reservationId: null,
            canSave: true,
            hasQuestionPlanGrants: async () => true,
            credit: 100,
            mode: 'Public',
            userId: user.id,
            authnUserId: user.id,
          },
          variantId: variant.id,
          receivedAt: new Date(),
          now: () => new Date(),
        });
        await deleteAssessmentInstanceGraceSave(admission.id);

        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(new Date(deadline.getTime() + EXAM_GRACE_FINALIZATION_DELAY_MS));
        await autoFinishExams.run();
        expect((await selectAssessmentInstanceById(assessmentInstanceId)).open).toBe(false);
      } finally {
        vi.useRealTimers();
        await features.delete('exam-grace-period', { user_id: user.id });
      }
    });
  });

  test.each([
    { name: 'without a native time limit', nativeOffset: null },
    { name: 'with a later native time limit', nativeOffset: 120_000 },
  ])(
    'leaves an idle PrairieTest-controlled exam open after the save window $name',
    async ({ nativeOffset }) => {
      await withConfig({ features: { 'exam-grace-period': true } }, async () => {
        const deadline = new Date(Date.now() - 1_000);
        const nativeDeadline =
          nativeOffset === null ? null : new Date(deadline.getTime() + nativeOffset);
        const { assessmentInstanceId, user } = await createIdleExam(nativeDeadline, true);
        const assessmentInstance = await selectAssessmentInstanceById(assessmentInstanceId);
        await withPTReservation(
          {
            userId: user.id,
            accessStart: assessmentInstance.date!,
            accessEnd: deadline,
            examUuid: exam1AutomaticTestSuite.examUuid,
          },
          async () => {
            await autoFinishExams.run();
            expect((await selectAssessmentInstanceById(assessmentInstanceId)).open).toBe(true);
            try {
              vi.useFakeTimers({ toFake: ['Date'] });
              vi.setSystemTime(new Date(deadline.getTime() + EXAM_GRACE_FINALIZATION_DELAY_MS));
              await autoFinishExams.run();
              expect((await selectAssessmentInstanceById(assessmentInstanceId)).open).toBe(true);
            } finally {
              vi.useRealTimers();
            }
          },
        );
      });
    },
  );
});
