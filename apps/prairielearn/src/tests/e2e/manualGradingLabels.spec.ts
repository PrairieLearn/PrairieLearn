import * as sqldb from '@prairielearn/postgres';

import { selectAssessmentQuestions } from '../../lib/assessment-question.js';
import {
  deleteAllAssessmentInstancesForAssessment,
  makeAssessmentInstance,
} from '../../lib/assessment.js';
import { dangerousFullSystemAuthz } from '../../lib/authz-data-lib.js';
import { createGroup } from '../../lib/groups.js';
import { selectAssessmentQuestionById } from '../../models/assessment-question.js';
import { selectAssessmentByShortName } from '../../models/assessment.js';
import { insertCourseInstancePermissions } from '../../models/course-permissions.js';
import {
  generateAndEnrollUsers,
  selectOptionalEnrollmentByUserId,
} from '../../models/enrollment.js';
import {
  addLabelToEnrollment,
  selectStudentLabelsInCourseInstance,
} from '../../models/student-label.js';
import { selectInstanceQuestionsForManualGrading } from '../../pages/instructorAssessmentManualGrading/assessmentQuestion/queries.js';
import { getOrCreateUser } from '../utils/auth.js';

import { expect, test } from './fixtures.js';

const sql = sqldb.loadSqlEquiv(import.meta.url);

test('manual grading label visibility, filtering, and assignment', async ({
  page,
  courseInstance,
}) => {
  test.setTimeout(120_000);
  const assessment = await selectAssessmentByShortName({
    course_instance_id: courseInstance.id,
    short_name: 'hw10-aiGrading',
  });
  // Other specs that share this worker's database may have created instances
  // of this assessment, but this test asserts on exact submission counts.
  await deleteAllAssessmentInstancesForAssessment(assessment.id, '1');
  const assessmentQuestionId = (
    await selectAssessmentQuestions({ assessment_id: assessment.id })
  )[0].assessment_question.id;
  const assessmentQuestion = await selectAssessmentQuestionById(assessmentQuestionId);
  const students = await generateAndEnrollUsers({
    count: 4,
    course_instance_id: courseInstance.id,
  });
  const labels = await selectStudentLabelsInCourseInstance(courseInstance);
  const section = labels.find((label) => label.name === 'Section A')!;
  const extraTime = labels.find((label) => label.name === 'Extra time')!;
  const memberships = [[section], [extraTime], [section, extraTime], []];
  for (const [index, student] of students.entries()) {
    const enrollment = await selectOptionalEnrollmentByUserId({
      userId: student.id,
      courseInstance,
      requiredRole: ['System'],
      authzData: dangerousFullSystemAuthz(),
    });
    for (const label of memberships[index]) {
      await addLabelToEnrollment({
        enrollment: enrollment!,
        label,
        authzData: dangerousFullSystemAuthz(),
      });
    }
    const assessmentInstanceId = await makeAssessmentInstance({
      assessment,
      user_id: student.id,
      authn_user_id: student.id,
      mode: 'Public',
      time_limit_min: null,
      date: new Date(),
      client_fingerprint_id: null,
    });
    await sqldb.execute(sql.mark_instance_question_for_manual_grading, {
      assessment_instance_id: assessmentInstanceId,
      assessment_question_id: assessmentQuestionId,
    });
  }
  const grader = await getOrCreateUser({
    uid: 'label-grader@example.com',
    name: 'Label grader',
    uin: 'label-grader',
  });
  await insertCourseInstancePermissions({
    course_id: courseInstance.course_id,
    course_instance_id: courseInstance.id,
    user_id: grader.id,
    course_instance_role: 'Student Data Editor',
    authn_user_id: grader.id,
  });

  await page.goto(
    `/pl/course_instance/${courseInstance.id}/instructor/assessment/${assessment.id}/manual_grading/assessment_question/${assessmentQuestionId}`,
  );
  const table = page.getByRole('grid', { name: 'Student instance questions' });
  const labelHeader = table.getByRole('columnheader').filter({ hasText: 'Labels' });
  await expect(page.getByText('Showing 4 of 4 submissions', { exact: true })).toBeVisible();
  await expect(labelHeader).toHaveCount(0);
  await page.getByRole('button', { name: 'View', exact: true }).click();
  await page.getByRole('checkbox', { name: 'Show student info', exact: true }).check();
  await expect(labelHeader).toBeVisible();

  const studentRow = (student: (typeof students)[number]) =>
    table.getByRole('row').filter({ hasText: student.uid });
  await expect(studentRow(students[0]).getByText(section.name, { exact: true })).toBeVisible();
  await expect(studentRow(students[0]).getByText(extraTime.name, { exact: true })).toHaveCount(0);
  await expect(studentRow(students[1]).getByText(extraTime.name, { exact: true })).toBeVisible();
  await expect(studentRow(students[1]).getByText(section.name, { exact: true })).toHaveCount(0);
  await expect(studentRow(students[2]).getByText(section.name, { exact: true })).toBeVisible();
  await expect(studentRow(students[2]).getByText(extraTime.name, { exact: true })).toBeVisible();
  await expect(studentRow(students[3]).getByText('—', { exact: true })).toHaveCount(1);

  await page.getByRole('checkbox', { name: 'Show student info', exact: true }).uncheck();
  await expect(labelHeader).toHaveCount(0);
  await page.getByRole('checkbox', { name: 'Show student info', exact: true }).check();
  await page.getByRole('button', { name: 'View', exact: true }).click();

  await page.getByRole('button', { name: 'Filter labels', exact: true }).click();
  await page.getByRole('searchbox', { name: 'Search labels' }).fill('Section');
  await expect(page.getByRole('checkbox', { name: 'Extra time', exact: true })).toHaveCount(0);
  await page.getByRole('checkbox', { name: 'Section A', exact: true }).check();
  await expect(page.getByText('Showing 2 of 4 submissions', { exact: true })).toBeVisible();
  await page.getByRole('searchbox', { name: 'Search labels' }).fill('');
  await page.getByRole('checkbox', { name: 'Extra time', exact: true }).check();
  await expect(page.getByText('Showing 3 of 4 submissions', { exact: true })).toBeVisible();
  await page.getByText('Exclude', { exact: true }).click();
  await expect(page.getByText('Showing 1 of 4 submissions', { exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(table.getByRole('link', { name: students[3].uid, exact: true })).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`student_labels=!${section.id},${extraTime.id}`));
  await page.reload();
  await expect(page.getByText('Showing 1 of 4 submissions', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Clear filters', exact: true }).click();
  await expect(page.getByText('Showing 4 of 4 submissions', { exact: true })).toBeVisible();
  await expect(page).not.toHaveURL(/student_labels=/);

  // Keep hidden rows selected to verify bulk assignment uses the filtered selection.
  await table.getByRole('columnheader').getByRole('checkbox').check();
  await page.getByRole('button', { name: 'Filter labels', exact: true }).click();
  await page.getByRole('checkbox', { name: 'Section A', exact: true }).check();
  await page.keyboard.press('Escape');
  await expect(page.getByText('Showing 2 of 4 submissions', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Tag for grading', exact: true }).click();
  await page
    .getByRole('button', { name: `Assign to: ${grader.name} (${grader.uid})`, exact: true })
    .click();
  await expect
    .poll(async () => {
      const rows = await selectInstanceQuestionsForManualGrading({
        assessment,
        assessment_question: assessmentQuestion,
      });
      return rows
        .map((row) => ({ userId: row.user!.id, graderId: row.assigned_grader?.id ?? null }))
        .sort((a, b) => Number(a.userId) - Number(b.userId));
    })
    .toEqual(
      students
        .map((student, index) => ({
          userId: student.id,
          graderId: memberships[index].includes(section) ? grader.id : null,
        }))
        .sort((a, b) => Number(a.userId) - Number(b.userId)),
    );
});

test('group manual grading omits student labels', async ({ page, courseInstance }) => {
  const assessment = await selectAssessmentByShortName({
    course_instance_id: courseInstance.id,
    short_name: 'exam14-groupWork',
  });
  const assessmentQuestionId = (
    await selectAssessmentQuestions({ assessment_id: assessment.id })
  )[0].assessment_question.id;
  const [groupUser] = await generateAndEnrollUsers({
    count: 1,
    course_instance_id: courseInstance.id,
  });
  await createGroup({
    course_instance: courseInstance,
    assessment,
    group_name: 'LabelTestGroup',
    uids: [groupUser.uid],
    authn_user_id: groupUser.id,
    authzData: dangerousFullSystemAuthz(),
  });
  const assessmentInstanceId = await makeAssessmentInstance({
    assessment,
    user_id: groupUser.id,
    authn_user_id: groupUser.id,
    mode: 'Public',
    time_limit_min: null,
    date: new Date(),
    client_fingerprint_id: null,
  });
  await sqldb.execute(sql.mark_instance_question_for_manual_grading, {
    assessment_instance_id: assessmentInstanceId,
    assessment_question_id: assessmentQuestionId,
  });
  await page.goto(
    `/pl/course_instance/${courseInstance.id}/instructor/assessment/${assessment.id}/manual_grading/assessment_question/${assessmentQuestionId}?columns=select,index,user_or_group_name,uid,student_labels&student_labels=1`,
  );
  const table = page.getByRole('grid', { name: 'Student instance questions' });
  await expect(page.getByText('Showing 1 of 1 submission', { exact: true })).toBeVisible();
  await expect(table.getByRole('columnheader').filter({ hasText: 'Labels' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Filter labels', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'View', exact: true }).click();
  const studentInfo = page.getByRole('checkbox', { name: 'Show student info', exact: true });
  await studentInfo.check();
  await expect(studentInfo).toBeChecked();
  await studentInfo.uncheck();
  await expect(table.getByRole('columnheader').filter({ hasText: 'Group name' })).toHaveCount(0);
  await studentInfo.check();
  await expect(studentInfo).toBeChecked();
  await expect(table.getByRole('columnheader').filter({ hasText: 'Group name' })).toBeVisible();
  await expect(table.getByRole('columnheader').filter({ hasText: 'Labels' })).toHaveCount(0);
});
