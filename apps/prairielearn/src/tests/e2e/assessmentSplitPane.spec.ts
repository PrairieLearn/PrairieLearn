import { selectAssessmentByTid } from '../../models/assessment.js';

import { expect, test } from './fixtures.js';

// A 1600 × 900 window at 200% zoom still uses the two-column layout.
test.use({ viewport: { width: 800, height: 450 } });

for (const { tab, tid, lastItem } of [
  { tab: 'questions', tid: 'exam23-printing', lastItem: 'brokenGrading' },
  {
    tab: 'access',
    tid: 'hw19-accessControlUi',
    lastItem: 'If a student matches multiple overrides',
  },
]) {
  test(`can scroll to the bottom of assessment ${tab} at high zoom`, async ({
    page,
    courseInstance,
  }) => {
    const assessment = await selectAssessmentByTid({ course_instance_id: courseInstance.id, tid });
    await page.goto(
      `/pl/course_instance/${courseInstance.id}/instructor/assessment/${assessment.id}/${tab}`,
    );

    const last = page.getByText(lastItem);
    await expect(last).toBeVisible();
    const pane = page.locator('.pl-ui-split-pane__left-body');
    await pane.hover();
    await page.mouse.wheel(0, 5000);
    await expect(last).toBeInViewport({ ratio: 0.99 });
  });
}
