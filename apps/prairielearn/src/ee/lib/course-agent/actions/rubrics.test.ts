import { afterAll, beforeAll, expect, it } from 'vitest';

import { loadSqlEquiv, queryRow, queryScalar } from '@prairielearn/postgres';
import { IdSchema } from '@prairielearn/zod';

import { makeAssessmentInstance } from '../../../../lib/assessment.js';
import { InstanceQuestionSchema } from '../../../../lib/db-types.js';
import * as manualGrading from '../../../../lib/manualGrading.js';
import { selectAssessmentByTid } from '../../../../models/assessment.js';
import { selectOptionalQuestionByQid } from '../../../../models/question.js';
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

it('creates, updates in place with grade recomputation, validates, and removes a rubric', async () => {
  const target = {
    course_instance_short_name: 'Sp15',
    assessment_tid: 'hw1-automaticTestSuite',
    qid: 'addNumbers',
  };
  const assessment = await selectAssessmentByTid({
    course_instance_id: '1',
    tid: target.assessment_tid,
  });
  const question = await selectOptionalQuestionByQid({ qid: 'addNumbers', course_id: '1' });
  expect(question).not.toBeNull();

  const assessment_instance_id = await makeAssessmentInstance({
    assessment,
    user_id: fixture.student.id,
    authn_user_id: fixture.student.id,
    mode: 'Public',
    time_limit_min: null,
    date: new Date(),
    client_fingerprint_id: null,
  });
  const iq = await queryRow(
    sql.select_instance_question_for_question,
    { assessment_instance_id, assessment_id: assessment.id, question_id: question!.id },
    InstanceQuestionSchema,
  );
  const variantId = await queryScalar(
    sql.insert_test_variant,
    { instance_question_id: iq.id, question_id: question!.id, user_id: fixture.student.id },
    IdSchema,
  );
  const submissionId = await queryScalar(
    sql.insert_test_submission,
    { variant_id: variantId, user_id: fixture.student.id },
    IdSchema,
  );

  const createInput = {
    ...target,
    starting_points: 0,
    min_points: 0,
    max_extra_points: 0,
    replace_auto_points: true,
    grader_guidelines: 'Award points for setup and final sum.',
    rubric_items: [
      {
        points: 2,
        description: 'Valid setup',
        grader_note: 'Accepts equivalent expressions.',
      },
      {
        points: 3,
        description: 'Correct final sum',
        always_show_to_students: false,
      },
    ],
  };

  expect(COURSE_AGENT_ACTIONS.set_assessment_question_rubric.describe(createInput)).toBe(
    'Set rubric with 2 items on addNumbers on hw1-automaticTestSuite in Sp15',
  );

  await expect(
    fixture.run('set_assessment_question_rubric', createInput, fixture.limited),
  ).rejects.toThrow('Student Data Editor');

  await expect(
    fixture.run('set_assessment_question_rubric', {
      ...createInput,
      replace_auto_points: false,
    }),
  ).rejects.toThrow('replace_auto_points to true');

  await expect(fixture.run('set_assessment_question_rubric', createInput)).resolves.toEqual({
    summary: 'Created rubric with 2 items on addNumbers on hw1-automaticTestSuite.',
  });

  const created = await selectCompleteRubric(iq.assessment_question_id);
  expect(created.rubric).toMatchObject({
    starting_points: 0,
    min_points: 0,
    max_extra_points: 0,
    replace_auto_points: true,
    grader_guidelines: 'Award points for setup and final sum.',
  });
  expect(created.rubric_items).toHaveLength(2);

  await manualGrading.updateInstanceQuestionScore({
    assessment,
    instance_question_id: iq.id,
    submission_id: submissionId,
    check_modified_at: null,
    score: {
      manual_rubric_data: {
        rubric_id: created.rubric!.id,
        applied_rubric_items: [{ rubric_item_id: created.rubric_items[0].id }],
        adjust_points: 0,
      },
    },
    authn_user_id: fixture.owner.id,
    skip_lti_outcomes: true,
  });

  await expect(
    fixture.run('set_assessment_question_rubric', {
      ...createInput,
      rubric_items: [{ id: '999999', points: 4, description: 'Invalid id' }],
    }),
  ).rejects.toThrow('Unknown rubric item ID 999999');

  await expect(
    fixture.run(
      'set_assessment_question_rubric',
      {
        course_instance_short_name: 'Sp15',
        assessment_tid: 'hw1-automaticTestSuite',
        assessment_question_id: iq.assessment_question_id,
        starting_points: 0,
        min_points: 0,
        max_extra_points: 0,
        replace_auto_points: true,
        rubric_items: [
          {
            id: created.rubric_items[0].id,
            points: 4,
            description: 'Valid setup',
            grader_note: null,
          },
          {
            id: created.rubric_items[1].id,
            points: 1,
            description: 'Correct final sum',
          },
        ],
      },
      fixture.assistant,
    ),
  ).resolves.toEqual({
    summary:
      'Updated rubric with 2 items on addNumbers on hw1-automaticTestSuite (recomputed 1 graded assessment instance).',
  });

  const updatedRubric = await selectCompleteRubric(iq.assessment_question_id);
  expect(updatedRubric.rubric_items[0].grader_note).toBe('');

  const recomputedIq = await queryRow(
    sql.select_instance_question_by_id,
    { id: iq.id },
    InstanceQuestionSchema,
  );
  expect(recomputedIq.points).toBe(4);

  await expect(fixture.run('delete_assessment_question_rubric', target)).resolves.toEqual({
    summary: 'Removed rubric from addNumbers on hw1-automaticTestSuite.',
  });
  expect((await selectCompleteRubric(iq.assessment_question_id)).rubric).toBeNull();
  await expect(fixture.run('delete_assessment_question_rubric', target)).rejects.toThrow(
    'has no rubric to remove',
  );
});
