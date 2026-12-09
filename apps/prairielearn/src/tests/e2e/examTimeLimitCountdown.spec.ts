import { makeAssessmentInstance } from '../../lib/assessment.js';
import { selectAssessmentByTid } from '../../models/assessment.js';
import { getConfiguredUser } from '../utils/auth.js';

import { expect, test } from './fixtures.js';

test('keeps unsaved answers when a timer refresh fails before expiry', async ({
  page,
  courseInstance,
}) => {
  const assessment = await selectAssessmentByTid({
    course_instance_id: courseInstance.id,
    tid: 'exam17-mixedRealTimeGrading',
  });
  const user = await getConfiguredUser();
  const instanceId = await makeAssessmentInstance({
    assessment,
    user_id: user.id,
    authn_user_id: user.id,
    mode: 'Public',
    time_limit_min: 30,
    date: new Date(),
    client_fingerprint_id: null,
  });

  await page.clock.install();
  await page.goto(`/pl/course_instance/${courseInstance.id}/assessment_instance/${instanceId}/`);
  await page.locator('a[href*="/instance_question/"]').first().click();
  await expect(page.locator('#countdownDisplay')).toHaveText(/min/);
  const answer = page.locator('input[name="s"]');
  await answer.fill('unfinished');
  await page.route('**/time_remaining', (route) => route.abort());
  await page.clock.fastForward(60_000);

  await expect(page.getByText('Failed to refresh exam timer.', { exact: false })).toBeVisible();
  await expect(answer).toHaveValue('unfinished');
});
