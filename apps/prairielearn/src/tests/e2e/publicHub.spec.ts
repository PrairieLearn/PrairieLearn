import { randomUUID } from 'node:crypto';

import { updateCourseSharingName } from '../../models/course.js';
import { writeAndSyncCourseData } from '../sync/util.js';

import { createTest, expect } from './fixtures.js';

const test = createTest({ features: { prairiehub: true, 'question-sharing': true } });

test('filters shared questions in place and returns to the first page', async ({
  page,
  enableFeatureFlag,
}) => {
  await enableFeatureFlag('question-sharing');
  const { syncResults } = await writeAndSyncCourseData({
    course: {
      name: 'HUB 101',
      title: 'Hub filters',
      topics: [{ name: 'Algebra', color: 'blue1' }],
    },
    courseInstances: {},
    questions: Object.fromEntries(
      Array.from({ length: 25 }, (_, i) => [
        `question-${i}`,
        {
          uuid: randomUUID(),
          title: `Practice problem ${i}`,
          topic: 'Algebra',
          type: 'v3',
          shareSourcePublicly: true,
          sharePublicly: i === 0,
        },
      ]),
    ),
  });
  await updateCourseSharingName({ course_id: syncResults.courseId, sharing_name: 'hub-filters' });
  await page.goto(`/pl/public/hub?course=${syncResults.courseId}&page=2`);
  await expect(page.getByText('Page 2 of 2')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Apply filters' })).toBeHidden();

  const search = page.getByRole('searchbox', { name: 'Search by title or topic' });
  await search.fill('Practice problem 1');
  await expect(page.getByText('11 questions', { exact: true })).toBeVisible();
  await expect(page.getByText('Page 1 of 1')).toBeVisible();
  await expect(search).toBeFocused();

  await page.getByLabel('Reuse options').selectOption({ label: 'Can link' });
  await expect(page.getByText('No questions match your filters.')).toBeVisible();
  await search.fill('');
  await expect(page.getByRole('heading', { name: 'Practice problem 0' })).toBeVisible();

  await page.getByText('Template (0)', { exact: true }).click();
  await expect(page.getByRole('radio', { name: /^Template/ })).toBeChecked();
  await expect(page.getByText('No questions match your filters.')).toBeVisible();
  await page.reload();
  await expect(page.getByLabel('Reuse options')).toHaveValue('reference');
  await expect(page.getByRole('radio', { name: /^Template/ })).toBeChecked();
});
