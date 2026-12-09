import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

import * as sqldb from '@prairielearn/postgres';

import * as autoFinishExams from '../cron/autoFinishExams.js';
import { makeAssessmentInstance } from '../lib/assessment.js';
import { SUBMISSION_GRACE_SERVER_DURATION_MS } from '../lib/client/submission-grace.js';
import { config } from '../lib/config.js';
import { features } from '../lib/features/index.js';
import { selectAssessmentInstanceById } from '../models/assessment-instance.js';
import { selectAssessmentByTid } from '../models/assessment.js';
import { generateAndEnrollUsers } from '../models/enrollment.js';

import { exam1AutomaticTestSuite, withPTReservation } from './helperExam.js';
import * as helperServer from './helperServer.js';
import { withConfig } from './utils/config.js';

const sql = sqldb.loadSqlEquiv(import.meta.url);

async function createIdleExam(deadline: Date | null, prairieTest = false) {
  const courseInstanceId = '1';
  const [user] = await generateAndEnrollUsers({
    count: 1,
    course_instance_id: courseInstanceId,
  });
  const assessment = await selectAssessmentByTid({
    course_instance_id: courseInstanceId,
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
  const idleAt = Date.now() - (config.autoFinishAgeMins + 1) * 60_000;
  await sqldb.execute(sql.make_exam_idle, {
    assessment_instance_id: assessmentInstanceId,
    date: new Date(idleAt - 60_000),
    modified_at: new Date(idleAt),
    date_limit: deadline,
  });
  return { assessmentInstanceId, user };
}

describe('Auto-finish exams', () => {
  beforeAll(helperServer.before());
  afterAll(helperServer.after);

  test("keeps an enabled student's idle exam open through the grace period", async () => {
    await withConfig({ features: { 'submission-grace-period': false } }, async () => {
      const deadline = new Date(Date.now() - 1_000);
      const disabledExam = await createIdleExam(deadline);
      await autoFinishExams.run();
      expect((await selectAssessmentInstanceById(disabledExam.assessmentInstanceId)).open).toBe(
        false,
      );

      const { assessmentInstanceId, user } = await createIdleExam(deadline);
      await features.enable('submission-grace-period', { user_id: user.id });
      try {
        await autoFinishExams.run();
        const assessmentInstance = await selectAssessmentInstanceById(assessmentInstanceId);
        expect(assessmentInstance.open).toBe(true);
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(new Date(deadline.getTime() + SUBMISSION_GRACE_SERVER_DURATION_MS));
        await autoFinishExams.run();
        expect((await selectAssessmentInstanceById(assessmentInstanceId)).open).toBe(false);
      } finally {
        vi.useRealTimers();
        await features.delete('submission-grace-period', { user_id: user.id });
      }
    });
  });

  test.each([
    { name: 'without a native time limit', nativeOffset: null },
    { name: 'with a later native time limit', nativeOffset: 120_000 },
  ])(
    'auto-closes an idle PrairieTest exam when its save window ends $name',
    async ({ nativeOffset }) => {
      await withConfig({ features: { 'submission-grace-period': true } }, async () => {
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
              vi.setSystemTime(new Date(deadline.getTime() + SUBMISSION_GRACE_SERVER_DURATION_MS));
              await autoFinishExams.run();
              expect((await selectAssessmentInstanceById(assessmentInstanceId)).open).toBe(false);
            } finally {
              vi.useRealTimers();
            }
          },
        );
      });
    },
  );
});
