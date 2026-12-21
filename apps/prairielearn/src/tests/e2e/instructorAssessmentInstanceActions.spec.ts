import { gradeAssessmentInstance, makeAssessmentInstance } from '../../lib/assessment.js';
import { getAssessmentInstanceUrl, getAssessmentStudentsUrl } from '../../lib/client/url.js';
import { selectAssessmentInstanceById } from '../../models/assessment-instance.js';
import { selectAssessmentByTid } from '../../models/assessment.js';
import { generateAndEnrollUsers } from '../../models/enrollment.js';
import { getOrCreateUser } from '../utils/auth.js';

import { expect, test } from './fixtures.js';

test('filter assessment instances by remaining status independently of sorting', async ({
  page,
  courseInstance,
}) => {
  const assessment = await selectAssessmentByTid({
    course_instance_id: courseInstance.id,
    tid: 'exam1-automaticTestSuite',
  });
  const [open, closed, timed] = await generateAndEnrollUsers({
    count: 3,
    course_instance_id: courseInstance.id,
  });
  for (const user of [open, closed, timed]) {
    const assessment_instance_id = await makeAssessmentInstance({
      assessment,
      user_id: user.id,
      authn_user_id: user.id,
      mode: 'Public',
      time_limit_min: user === timed ? 30 : null,
      date: new Date(),
      client_fingerprint_id: null,
    });
    if (user === closed) {
      await gradeAssessmentInstance({
        assessment_instance_id,
        user_id: user.id,
        authn_user_id: user.id,
        requireOpen: true,
        close: true,
        ignoreGradeRateLimit: true,
        ignoreRealTimeGradingDisabled: true,
        client_fingerprint_id: null,
      });
    }
  }

  await page.goto(
    getAssessmentStudentsUrl({ courseInstanceId: courseInstance.id, assessmentId: assessment.id }),
  );
  const row = (uid: string) => page.getByRole('row').filter({ hasText: uid });
  const filter = page.getByRole('button', { name: 'Filter remaining', exact: true });
  await expect(row(closed.uid)).toContainText('Closed');
  await filter.click();
  const openStatus = page.getByRole('checkbox', { name: 'Open (no time limit)' });
  await openStatus.check();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: /Sort name,/ }).click();
  await expect(page).toHaveURL(/sort=name/);
  await page.reload();
  await expect(row(open.uid)).toBeVisible();
  await expect(row(closed.uid)).toHaveCount(0);
  await expect(row(timed.uid)).toHaveCount(0);

  await filter.click();
  await page.getByRole('checkbox', { name: 'Closed', exact: true }).check();
  await expect(row(closed.uid)).toBeVisible();
  await expect(row(open.uid)).toBeVisible();
  await expect(row(timed.uid)).toHaveCount(0);
  await openStatus.uncheck();
  await expect(row(open.uid)).toHaveCount(0);
  await expect(row(closed.uid)).toBeVisible();
  await page.getByRole('button', { name: 'Clear', exact: true }).click();
  await page.getByRole('textbox', { name: 'Remaining (in minutes)' }).fill('>0');
  await expect(row(timed.uid)).toBeVisible();
  await expect(row(open.uid)).toHaveCount(0);
  await expect(row(closed.uid)).toHaveCount(0);
});

test('changing the time limit from instance details only updates that instance', async ({
  page,
  courseInstance,
}) => {
  const assessment = await selectAssessmentByTid({
    course_instance_id: courseInstance.id,
    tid: 'exam1-automaticTestSuite',
  });
  const instanceIds = [];
  for (const index of [1, 2]) {
    const user = await getOrCreateUser({
      uid: `assessment_instance_actions_${index}@example.com`,
      name: `Assessment Instance Actions Test User ${index}`,
      uin: `12345000${index}`,
    });
    instanceIds.push(
      await makeAssessmentInstance({
        assessment,
        user_id: user.id,
        authn_user_id: user.id,
        mode: 'Public',
        time_limit_min: 30,
        date: new Date(),
        client_fingerprint_id: null,
      }),
    );
  }
  const [targetId, otherId] = instanceIds;
  const targetBefore = await selectAssessmentInstanceById(targetId);
  const otherBefore = await selectAssessmentInstanceById(otherId);

  await page.goto(
    getAssessmentInstanceUrl({
      courseInstanceId: courseInstance.id,
      assessmentInstanceId: targetId,
    }),
  );
  await page.getByRole('button', { name: 'Actions', exact: true }).click();
  await page.getByRole('button', { name: 'Change time limit', exact: true }).click();

  const dialog = page.getByRole('dialog');
  await dialog.getByRole('combobox', { name: 'Time limit options' }).selectOption('set_total');
  await dialog.getByRole('spinbutton', { name: 'Time value' }).fill('60');
  await Promise.all([
    page.waitForEvent('load'),
    dialog.getByRole('button', { name: 'Set', exact: true }).click(),
  ]);
  await expect(dialog).not.toBeVisible();

  const targetAfter = await selectAssessmentInstanceById(targetId);
  const otherAfter = await selectAssessmentInstanceById(otherId);
  expect(targetAfter.date_limit).toEqual(new Date(targetBefore.date!.getTime() + 60 * 60 * 1000));
  expect(otherAfter.date_limit).toEqual(otherBefore.date_limit);

  await page.getByRole('button', { name: 'Actions', exact: true }).click();
  await page.getByRole('button', { name: 'Change time limit', exact: true }).click();
  await expect(dialog).toContainText('Total time limit: 60 min');
});
