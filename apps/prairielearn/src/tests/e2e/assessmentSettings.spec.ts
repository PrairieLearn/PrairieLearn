import { selectCourseById } from '../../models/course.js';
import { updateCourseRepository } from '../helperCourse.js';

import { expect, test } from './fixtures.js';

test('a saved assessment rename updates the GitHub link and management dialogs', async ({
  page,
  courseInstance,
}) => {
  const course = await selectCourseById(courseInstance.course_id);
  await updateCourseRepository({
    courseId: course.id,
    repository: 'git@github.com:PrairieLearn/pl-qa101.git',
  });
  try {
    await page.goto(
      `/pl/course_instance/${courseInstance.id}/instructor/instance_admin/assessments`,
    );
    await page.getByRole('link', { name: 'Empty assessment for editor testing' }).click();
    await page.getByRole('link', { name: 'Settings', exact: true }).click();
  } finally {
    await updateCourseRepository({ courseId: course.id, repository: course.repository });
  }

  const shortName = page.getByLabel('Short name', { exact: true });
  const originalName = await shortName.inputValue();
  const githubLink = page.getByRole('link', { name: 'View on GitHub' });
  const assessmentsUrl =
    'https://github.com/PrairieLearn/pl-qa101/tree/master/courseInstances/Sp15/assessments';
  const save = page.getByRole('button', { name: 'Save', exact: true });
  await shortName.fill('practice/vectors');
  await expect(githubLink).toHaveAttribute('href', `${assessmentsUrl}/${originalName}`);
  await save.click();
  await expect(page.getByText('Assessment updated successfully.')).toBeVisible();
  await expect(githubLink).toHaveAttribute('href', `${assessmentsUrl}/practice/vectors`);

  const dialog = page.getByRole('dialog');
  await page.getByRole('button', { name: 'Make a copy' }).click();
  await expect(dialog).toContainText('Making a copy of practice/vectors.');
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await page.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(dialog).toContainText('delete the assessment practice/vectors?');
  await dialog.getByRole('button', { name: 'Cancel' }).click();

  await shortName.fill(originalName);
  await save.click();
  await expect(githubLink).toHaveAttribute('href', `${assessmentsUrl}/${originalName}`);
});
