import { afterAll, beforeAll, expect, it } from 'vitest';
import { z } from 'zod';

import { execute, loadSqlEquiv, queryRow, queryRows, queryScalar } from '@prairielearn/postgres';
import { IdSchema } from '@prairielearn/zod';

import { makeAssessmentInstance } from '../../../../lib/assessment.js';
import { InstanceQuestionSchema, SubmissionSchema } from '../../../../lib/db-types.js';
import * as manualGrading from '../../../../lib/manualGrading.js';
import { selectAssessmentQuestionById } from '../../../../models/assessment-question.js';
import { selectAssessmentByTid } from '../../../../models/assessment.js';
import { selectCompleteRubric } from '../../../../models/rubrics.js';
import * as helperDb from '../../../../tests/helperDb.js';

import { type CourseActionTestFixture, setupCourseActionTest } from './test-utils.js';

import { COURSE_AGENT_ACTIONS } from './index.js';

const sql = loadSqlEquiv(import.meta.url);

let fixture: CourseActionTestFixture;

beforeAll(async () => {
  fixture = await setupCourseActionTest();
});
afterAll(helperDb.after);

it('grades submissions with and without rubrics, preserves auto_points unless overridden, and enforces permissions', async () => {
  const assessmentRef = {
    course_instance_short_name: 'Sp15',
    assessment_tid: 'hw1-automaticTestSuite',
  };
  const assessment = await selectAssessmentByTid({
    course_instance_id: '1',
    tid: assessmentRef.assessment_tid,
  });
  const assessment_instance_id = await makeAssessmentInstance({
    assessment,
    user_id: fixture.student.id,
    authn_user_id: fixture.student.id,
    mode: 'Public',
    time_limit_min: null,
    date: new Date(),
    client_fingerprint_id: null,
  });
  const iqs = await queryRows(
    sql.select_instance_questions_for_assessment_instance,
    { assessment_instance_id },
    InstanceQuestionSchema.extend({ qid: z.string() }),
  );
  const firstIq = iqs[0];
  const unansweredIq = iqs[1];
  const firstAq = await selectAssessmentQuestionById(firstIq.assessment_question_id);

  const variantId = await queryScalar(
    sql.insert_test_variant,
    {
      instance_question_id: firstIq.id,
      question_id: firstAq.question_id,
      user_id: fixture.student.id,
    },
    IdSchema,
  );
  const submissionId = await queryScalar(
    sql.insert_test_submission,
    { variant_id: variantId, user_id: fixture.student.id, score: 0.5 },
    IdSchema,
  );
  await execute(sql.set_instance_question_initial_auto_points, {
    instance_question_id: firstIq.id,
    auto_points: 1,
  });

  const nonRubricInput = {
    ...assessmentRef,
    instance_question_id: firstIq.id,
    manual_points: 2.5,
    submission_note: 'Nice setup, check sign in step 2.',
  };
  expect(COURSE_AGENT_ACTIONS.grade_instance_question.describe(nonRubricInput)).toBe(
    `Grade instance question ${firstIq.id} on hw1-automaticTestSuite in Sp15 (2.5 manual pts, feedback note)`,
  );

  await expect(
    fixture.run('grade_instance_question', nonRubricInput, fixture.limited),
  ).rejects.toThrow('Student Data Editor');
  await expect(
    fixture.run('grade_instance_question', {
      ...assessmentRef,
      instance_question_id: unansweredIq.id,
      manual_points: 1,
    }),
  ).rejects.toThrow('no student submission to grade');
  await expect(
    fixture.run('grade_instance_question', {
      ...assessmentRef,
      instance_question_id: firstIq.id,
      rubric_item_ids: ['1'],
    }),
  ).rejects.toThrow('no manual grading rubric');

  await expect(fixture.run('grade_instance_question', nonRubricInput)).resolves.toEqual({
    summary: `Graded instance question ${firstIq.id} (${firstIq.qid}) on hw1-automaticTestSuite: 3.5 / ${firstAq.max_points ?? 0} points (2.5 manual, 1 auto).`,
  });
  const afterNonRubricIq = await queryRow(
    sql.select_instance_question_by_id,
    { id: firstIq.id },
    InstanceQuestionSchema,
  );
  expect(afterNonRubricIq).toMatchObject({
    manual_points: 2.5,
    auto_points: 1,
    points: 3.5,
    requires_manual_grading: false,
    is_ai_graded: false,
    last_grader: fixture.owner.id,
  });
  const afterNonRubricSub = await queryRow(
    sql.select_submission_by_id,
    { id: submissionId },
    SubmissionSchema,
  );
  expect(afterNonRubricSub.override_score).toBeNull();
  expect(afterNonRubricSub.feedback).toMatchObject({
    manual: 'Nice setup, check sign in step 2.',
  });

  await manualGrading.updateAssessmentQuestionRubric({
    assessment,
    assessment_question_id: firstAq.id,
    use_rubric: true,
    replace_auto_points: true,
    starting_points: 0,
    min_points: 0,
    max_extra_points: 0,
    grader_guidelines: null,
    tag_for_manual_grading: true,
    rubric_items: [
      {
        order: 0,
        points: 3,
        description: 'Method',
        always_show_to_students: true,
      },
      {
        order: 1,
        points: 2,
        description: 'Final value',
        always_show_to_students: true,
      },
    ],
    authn_user_id: fixture.owner.id,
  });
  const { rubric_items } = await selectCompleteRubric(firstAq.id);

  await expect(fixture.run('grade_instance_question', nonRubricInput)).rejects.toThrow(
    'uses a manual grading rubric',
  );
  await expect(
    fixture.run('grade_instance_question', {
      ...assessmentRef,
      instance_question_id: firstIq.id,
      rubric_item_ids: ['999999'],
    }),
  ).rejects.toThrow('Unknown rubric item ID 999999');

  const rubricInput = {
    ...assessmentRef,
    instance_question_id: firstIq.id,
    rubric_item_ids: [rubric_items[0].id],
    adjust_points: -0.5,
  };
  expect(COURSE_AGENT_ACTIONS.grade_instance_question.describe(rubricInput)).toBe(
    `Grade instance question ${firstIq.id} on hw1-automaticTestSuite in Sp15 (1 rubric item, -0.5 adjustment)`,
  );
  await expect(
    fixture.run('grade_instance_question', rubricInput, fixture.assistant),
  ).resolves.toEqual({
    summary: `Graded instance question ${firstIq.id} (${firstIq.qid}) on hw1-automaticTestSuite: 2.5 / ${firstAq.max_points ?? 0} points (1.5 manual, 1 auto).`,
  });

  const afterRubricSub = await queryRow(
    sql.select_submission_by_id,
    { id: submissionId },
    SubmissionSchema,
  );
  // Omitting submission_note preserves the existing feedback note.
  expect(afterRubricSub.feedback).toMatchObject({
    manual: 'Nice setup, check sign in step 2.',
  });
  expect(afterRubricSub.manual_rubric_grading_id).not.toBeNull();
});
