import { dangerousFullSystemAuthz } from '../../lib/authz-data-lib.js';
import {
  insertCourseInstancePermissions,
  insertCoursePermissionsByUserUid,
} from '../../models/course-permissions.js';
import { ensureUncheckedEnrollment } from '../../models/enrollment.js';
import { upsertNewsItem } from '../../models/news-items.js';
import { type AuthUser, getOrCreateUser } from '../utils/auth.js';

import { createTest, expect, test } from './fixtures.js';

const newsletterPromoUrl = 'https://example.com/newsletter/2026';
const reader = {
  uid: 'newsletter-reader@example.com',
  name: 'Newsletter reader',
  uin: 'newsletter-reader',
  email: 'delivery@example.com',
};
const promoTest = createTest({
  newsletterPromoUrl,
  newsFeedUrl: 'https://example.com/feed.xml',
  authUid: reader.uid,
  authName: reader.name,
  authUin: reader.uin,
});
const promoName = 'PrairieLearn 2026 in review';
const openName = 'Open 2026 in review';
const reviewName = 'See 2026 in review';
const signUpName = 'Email me future updates';
const day = 24 * 60 * 60 * 1000;

async function createInstructor(courseId: string, account: AuthUser = reader) {
  const user = await getOrCreateUser(account);
  await insertCoursePermissionsByUserUid({
    course_id: courseId,
    uid: user.uid,
    course_role: 'Previewer',
    authn_user_id: user.id,
  });
  return user;
}

test('the newsletter launch is off by default', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('complementary', { name: promoName })).toHaveCount(0);
  expect(await page.content()).not.toContain('data-component="NewsletterPromo"');
});

const student = { uid: 'newsletter-student@example.com', name: 'Student', uin: 'promo-student' };
const studentTest = createTest({
  newsletterPromoUrl,
  authUid: student.uid,
  authName: student.name,
  authUin: student.uin,
});
studentTest(
  'only starts the first view when the user has instructor access',
  async ({ page, courseInstance }) => {
    const user = await getOrCreateUser(student);
    await ensureUncheckedEnrollment({
      userId: user.id,
      courseInstance,
      authzData: dangerousFullSystemAuthz(),
      requiredRole: ['System'],
      actionDetail: 'implicit_joined',
    });
    const courseUrl = `/pl/course_instance/${courseInstance.id}`;
    async function expectNoPromo(url: string) {
      const response = await page.goto(url);
      expect(response!.ok()).toBe(true);
      expect(await page.content()).not.toContain('data-component="NewsletterPromo"');
    }
    await expectNoPromo('/');
    await expectNoPromo('/pl/settings');
    await expectNoPromo(`${courseUrl}/assessments`);

    await insertCourseInstancePermissions({
      course_id: courseInstance.course_id,
      course_instance_id: courseInstance.id,
      user_id: user.id,
      course_instance_role: 'Student Data Viewer',
      authn_user_id: user.id,
    });
    await expectNoPromo(`${courseUrl}/assessments`);
    const response = await page.goto(`${courseUrl}/instructor/instance_admin/assessments`);
    expect(response!.ok()).toBe(true);
    await expect(page.getByRole('complementary', { name: promoName })).toBeVisible();
  },
);

promoTest(
  'pins the review above News and starts minimized on subsequent pages',
  async ({ page, courseInstance }) => {
    await createInstructor(courseInstance.course_id);
    await upsertNewsItem({
      title: 'Regular post',
      link: 'https://example.com/post',
      pub_date: new Date(),
      guid: `newsletter-post-${Date.now()}`,
      categories: [],
    });

    await page.goto('/');
    const news = page.getByTestId('news-alert');
    const pinned = news.getByRole('link').first();
    await expect(pinned).toContainText(promoName);
    await expect(pinned.getByText('Year in review')).toBeVisible();
    await expect(pinned.getByText('Today')).toBeVisible();
    await expect(pinned).toHaveAttribute('href', newsletterPromoUrl);
    await expect(news.getByRole('link', { name: /Regular post/ })).toBeVisible();

    const promo = page.getByRole('complementary', { name: promoName });
    await expect(promo.getByText('New', { exact: true })).toBeVisible();
    await expect(promo.getByRole('link', { name: reviewName })).toHaveAttribute(
      'href',
      newsletterPromoUrl,
    );
    await news.getByRole('button', { name: 'Dismiss all' }).click();
    await expect(news).toBeHidden();
    const tab = page.getByRole('button', { name: openName });
    await expect(tab).toBeVisible();
    await expect(tab).not.toBeFocused();
    await expect(promo.getByRole('heading')).toBeHidden();
    await page.goto(`/pl/course/${courseInstance.course_id}/course_admin/questions`);
    await expect(page.getByRole('link', { name: 'Questions', exact: true })).toBeVisible();
    await expect(tab).toBeVisible();
    await tab.click();
    await expect(promo.getByRole('heading', { name: promoName })).toBeFocused();
  },
);

promoTest('remembers minimized Scout per instructor', async ({ page, courseInstance }) => {
  await createInstructor(courseInstance.course_id);
  await page.goto('/');
  const promo = page.getByRole('complementary', { name: promoName });
  await promo.getByRole('button', { name: 'Minimize' }).press('Enter');
  const tab = page.getByRole('button', { name: openName });
  await expect(tab).toBeFocused();
  await expect(page.getByRole('tooltip', { name: '2026 in review' })).toBeVisible();
  await expect(page.getByRole('button', { name: "Don't show again" })).toHaveCount(0);
  await page.goto('/pl/settings');
  await expect(page.getByRole('heading', { name: 'User profile' })).toBeVisible();
  await expect(tab).toBeVisible();
  await expect(promo).toBeHidden();
  await page.goto('/pl/logout');
  await expect(page).toHaveURL(/\/pl\/login/);
  expect(await page.content()).not.toContain(newsletterPromoUrl);

  const secondReader = {
    uid: 'second-reader@example.com',
    name: 'Another reader',
    uin: null,
    email: 'other-inbox@example.com',
  };
  await createInstructor(courseInstance.course_id, secondReader);
  await page.getByLabel('UID', { exact: true }).fill(secondReader.uid);
  await page.getByLabel('Name', { exact: true }).fill(secondReader.name);
  await page.getByLabel('Email', { exact: true }).fill(secondReader.email);
  await page.getByRole('button', { name: 'Dev Mode Login' }).click();
  await expect(promo.getByRole('button', { name: signUpName })).toBeVisible();
  await expect(tab).toBeHidden();
});

promoTest('signing up also hides a card open in another tab', async ({ page, courseInstance }) => {
  await createInstructor(courseInstance.course_id);
  await page.goto('/');
  const promo = page.getByRole('complementary', { name: promoName });
  await expect(promo).toBeVisible();

  const otherPage = await page.context().newPage();
  await otherPage.goto('/pl/settings');
  const tab = otherPage.getByRole('button', { name: openName });
  await tab.hover();
  await expect(otherPage.getByRole('tooltip', { name: '2026 in review' })).toBeVisible();
  await tab.click();
  await otherPage.getByRole('button', { name: signUpName }).click();
  await expect(otherPage.getByRole('heading', { name: "You're on the list!" })).toBeVisible();
  await expect(promo).toBeHidden();
  await expect(page.getByRole('button', { name: openName })).toBeHidden();
});

promoTest(
  'pauses the first countdown for hover and focus and never times out a reopened card',
  async ({ page, courseInstance }) => {
    await createInstructor(courseInstance.course_id);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.clock.install();
    await page.goto('/pl/settings');
    const promo = page.getByRole('complementary', { name: promoName });
    const recap = promo.getByRole('link', { name: reviewName });
    await expect(recap).toBeVisible();
    expect(await promo.evaluate((card) => card.contains(document.activeElement))).toBe(false);
    await page.clock.fastForward(20_000);
    await promo.hover();
    await page.clock.fastForward(61_000);
    await expect(recap).toBeVisible();
    await recap.focus();
    await page.mouse.move(0, 0);
    await page.clock.fastForward(61_000);
    await expect(recap).toBeVisible();
    await recap.blur();
    await page.clock.fastForward(30_000);
    await expect(recap).toBeVisible();
    await page.clock.fastForward(11_000);
    const tab = page.getByRole('button', { name: openName });
    await expect(tab).toBeVisible();
    await expect(tab).toBeFocused();
    await tab.click();
    const heading = promo.getByRole('heading', { name: promoName });
    await expect(heading).toBeFocused();
    await heading.blur();
    await page.mouse.move(0, 0);
    await page.clock.fastForward(61_000);
    await expect(recap).toBeVisible();
  },
);

promoTest('old dismissals do not extend the 14-day window', async ({ page, courseInstance }) => {
  const user = await createInstructor(courseInstance.course_id);
  await page.clock.install();
  await page.goto('/');
  const promo = page.getByRole('complementary', { name: promoName });
  await promo.getByRole('button', { name: 'Minimize' }).click();
  const tab = page.getByRole('button', { name: openName });
  await expect(tab).toBeVisible();
  await page.evaluate(
    (id) => localStorage.setItem(`pl:newsletter-promo:${id}`, 'dismissed'),
    user.id,
  );
  await page.clock.fastForward(13 * day);
  await page.reload();
  await expect(tab).toBeVisible();
  await page.clock.fastForward(day);
  await expect(tab).toBeHidden();
  await expect(promo).toBeHidden();
});

const expiryTest = createTest({ newsletterPromoUrl, newsletterPromoDurationDays: 2 });
expiryTest('expires from the first view even after navigating and reopening', async ({ page }) => {
  await page.clock.install();
  await page.goto('/');
  const heading = page.getByRole('heading', { name: promoName });
  const tab = page.getByRole('button', { name: openName });
  await expect(heading).toBeVisible();
  await page.clock.fastForward(day);
  await page.reload();
  await expect(tab).toBeVisible();
  await tab.click();
  await expect(heading).toBeVisible();
  await page.clock.fastForward(day);
  await expect(heading).toBeHidden();
  await expect(tab).toBeHidden();
  await page.reload();
  await expect(heading).toBeHidden();
  await expect(tab).toBeHidden();
});

promoTest(
  'shows the account email only after a successful sign-up and remembers the subscription',
  async ({ page, courseInstance }) => {
    await createInstructor(courseInstance.course_id);
    await page.clock.install();
    await page.goto('/pl/settings');
    const promo = page.getByRole('complementary', { name: promoName });
    const signUp = promo.getByRole('button', { name: signUpName });
    await expect(signUp).toBeVisible();
    await expect(promo).not.toContainText(reader.email);
    await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 1000);
    // Simulate one failed write in the local-only stub.
    await page.evaluate(() => {
      const original = Object.getOwnPropertyDescriptor(Storage.prototype, 'setItem')!;
      Storage.prototype.setItem = () => {
        Object.defineProperty(Storage.prototype, 'setItem', original);
        throw new DOMException('Storage full', 'QuotaExceededError');
      };
    });
    await signUp.click();
    await expect(promo.getByRole('button', { name: /Signing up/ })).toBeDisabled();
    await page.clock.fastForward(1000);
    await expect(promo.getByRole('alert')).toContainText('Please try again.');
    await signUp.click();
    await page.clock.fastForward(1000);
    await expect(promo.getByRole('heading', { name: "You're on the list!" })).toBeVisible();
    await expect(promo).toContainText(`Future updates will go to ${reader.email}.`);
    await expect(promo.getByRole('link', { name: reviewName })).toBeFocused();
    await expect(promo.getByRole('alert')).toHaveCount(0);
    await expect(signUp).toHaveCount(0);
    await expect(promo.getByRole('link', { name: reviewName })).toHaveAttribute(
      'href',
      newsletterPromoUrl,
    );
    expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain(reader.email);
    await page.clock.resume();
    await promo.getByRole('button', { name: 'Minimize' }).click();
    await expect(promo).toBeHidden();
    await expect(page.getByRole('button', { name: openName })).toBeHidden();
    await page.goto('/');
    await expect(promo).toBeHidden();
    await expect(page.getByRole('button', { name: openName })).toBeHidden();
  },
);

const maintenanceTest = createTest({ newsletterPromoUrl, announcementHtml: 'Planned maintenance' });
maintenanceTest('gives the maintenance banner priority', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByText('Planned maintenance')).toBeVisible();
  expect(await page.content()).not.toContain('data-component="NewsletterPromo"');
  await expect(page.getByRole('complementary', { name: promoName })).toHaveCount(0);
});

const noEmailReader = {
  uid: 'newsletter-no-email@example.com',
  name: 'Reader without email',
  uin: 'newsletter-no-email',
  email: null,
};
const noEmailTest = createTest({
  newsletterPromoUrl,
  authUid: noEmailReader.uid,
  authName: noEmailReader.name,
  authUin: noEmailReader.uin,
  authEmail: null,
});
noEmailTest(
  'offers a read-only review on mobile without animation for reduced motion',
  async ({ page, courseInstance }) => {
    await createInstructor(courseInstance.course_id, noEmailReader);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.setViewportSize({ width: 360, height: 740 });
    await page.goto('/');
    const promo = page.getByRole('complementary', { name: promoName });
    await expect(promo.getByRole('link', { name: reviewName })).toBeInViewport({ ratio: 1 });
    expect(await promo.boundingBox()).toMatchObject({ x: 16, width: 360 - 2 * 16 });
    await expect(promo.getByRole('button', { name: signUpName })).toHaveCount(0);
    await expect(promo).not.toContainText('newsletter-no-email@example.com');
    expect(await promo.evaluate((card) => card.getAnimations({ subtree: true }).length)).toBe(0);
    await promo.getByRole('button', { name: 'Minimize' }).click();
    const tab = page.getByRole('button', { name: openName });
    await expect(tab).toBeInViewport({ ratio: 1 });
    expect(await tab.boundingBox()).toMatchObject({ width: 64, height: 64 });
    // The minimized tab must leave the rightmost footer link usable.
    await page.getByRole('link', { name: 'Instagram' }).click({ trial: true });
  },
);
