import { insertCoursePermissionsByUserUid } from '../../models/course-permissions.js';
import { upsertNewsItem } from '../../models/news-items.js';
import { getOrCreateUser } from '../utils/auth.js';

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
const promoName = 'PrairieLearn newsletter';

test('the newsletter launch is off by default', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('complementary', { name: promoName })).toHaveCount(0);
  expect(await page.content()).not.toContain('data-component="NewsletterPromo"');
});

promoTest(
  'pins the same recap above unread News and remembers dismissal on another page',
  async ({ page, courseInstance }) => {
    const user = await getOrCreateUser(reader);
    await insertCoursePermissionsByUserUid({
      course_id: courseInstance.course_id,
      uid: user.uid,
      course_role: 'Previewer',
      authn_user_id: user.id,
    });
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
    await expect(pinned).toContainText('PrairieLearn 2026 recap: everything new this year');
    await expect(pinned.getByText('Newsletter')).toBeVisible();
    await expect(pinned.getByText('Today')).toBeVisible();
    await expect(pinned).toHaveAttribute('href', newsletterPromoUrl);
    await expect(news.getByRole('link', { name: /Regular post/ })).toBeVisible();

    const promo = page.getByRole('complementary', { name: promoName });
    await expect(promo.getByRole('link', { name: 'Read the recap' })).toHaveAttribute(
      'href',
      newsletterPromoUrl,
    );
    await news.getByRole('button', { name: 'Dismiss all' }).click();
    await expect(news).toBeHidden();
    await expect(promo).toBeVisible();
    await page.goto(`/pl/course/${courseInstance.course_id}/course_admin/questions`);
    await expect(page.getByRole('link', { name: 'Questions', exact: true })).toBeVisible();
    await expect(promo).toBeVisible();
    await promo.getByRole('button', { name: 'Dismiss' }).click();
    await expect(promo).toBeHidden();
    await page.goto('/pl/settings');
    await expect(page.getByRole('heading', { name: 'User profile' })).toBeVisible();
    await expect(promo).toBeHidden();
  },
);

promoTest('keeps dismissal private to one account on a shared browser', async ({ page }) => {
  await getOrCreateUser(reader);
  await page.goto('/');
  const promo = page.getByRole('complementary', { name: promoName });
  await promo.getByRole('button', { name: 'Dismiss' }).click();
  await page.goto('/pl/logout');
  await expect(page).toHaveURL(/\/pl\/login/);
  expect(await page.content()).not.toContain(newsletterPromoUrl);

  await page.getByLabel('UID', { exact: true }).fill('second-reader@example.com');
  await page.getByLabel('Name', { exact: true }).fill('Another reader');
  await page.getByLabel('Email', { exact: true }).fill('other-inbox@example.com');
  await page.getByRole('button', { name: 'Dev Mode Login' }).click();
  await expect(promo).toContainText('other-inbox@example.com');
  await expect(promo).not.toContainText(reader.email);
});

promoTest(
  'pauses the countdown for hover and focus, then expires for just this page',
  async ({ page }) => {
    await getOrCreateUser(reader);
    await page.clock.install();
    await page.goto('/pl/settings');
    const promo = page.getByRole('complementary', { name: promoName });
    const recap = promo.getByRole('link', { name: 'Read the recap' });
    await expect(recap).toBeVisible();
    expect(await promo.evaluate((card) => card.contains(document.activeElement))).toBe(false);
    await page.clock.fastForward(20_000);
    await promo.hover();
    await page.clock.fastForward(61_000);
    await expect(promo).toBeVisible();
    await recap.focus();
    await page.mouse.move(0, 0);
    await page.clock.fastForward(61_000);
    await expect(promo).toBeVisible();
    await recap.blur();
    await page.clock.fastForward(30_000);
    await expect(promo).toBeVisible();
    await page.clock.fastForward(11_000);
    await expect(promo).toBeHidden();
    await page.reload();
    await expect(promo).toBeVisible();
  },
);

promoTest(
  'shows the account email, handles a failed sign-up and remembers a successful retry',
  async ({ page }) => {
    await getOrCreateUser(reader);
    await page.clock.install();
    await page.goto('/pl/settings');
    const promo = page.getByRole('complementary', { name: promoName });
    await expect(promo).toContainText(reader.email);
    await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 1000);
    // Simulate one failed write in the local-only stub.
    await page.evaluate(() => {
      const original = Object.getOwnPropertyDescriptor(Storage.prototype, 'setItem')!;
      Storage.prototype.setItem = () => {
        Object.defineProperty(Storage.prototype, 'setItem', original);
        throw new DOMException('Storage full', 'QuotaExceededError');
      };
    });
    const signUp = promo.getByRole('button', { name: 'Sign me up' });
    await signUp.click();
    await expect(promo.getByRole('button', { name: /Signing up/ })).toBeDisabled();
    await page.clock.fastForward(1000);
    await expect(promo.getByRole('alert')).toContainText('Please try again.');
    await signUp.click();
    await page.clock.fastForward(1000);
    await expect(promo.getByRole('heading', { name: "You're on the list!" })).toBeVisible();
    await expect(promo).toContainText(`The next issue goes to ${reader.email}`);
    await expect(promo.getByRole('link', { name: 'Read the recap' })).toBeFocused();
    await expect(promo.getByRole('alert')).toHaveCount(0);
    await expect(signUp).toHaveCount(0);
    await expect(promo.getByRole('link', { name: 'Read the recap' })).toHaveAttribute(
      'href',
      newsletterPromoUrl,
    );
    expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain(reader.email);
    await page.clock.resume();
    await page.goto('/');
    await expect(promo).toBeHidden();
  },
);

const maintenanceTest = createTest({ newsletterPromoUrl, announcementHtml: 'Planned maintenance' });
maintenanceTest('gives the maintenance banner priority', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByText('Planned maintenance')).toBeVisible();
  expect(await page.content()).not.toContain('data-component="NewsletterPromo"');
  await expect(page.getByRole('complementary', { name: promoName })).toHaveCount(0);
});

const noEmailTest = createTest({
  newsletterPromoUrl,
  authUid: 'newsletter-no-email@example.com',
  authUin: 'newsletter-no-email',
  authEmail: null,
});
noEmailTest('offers a read-only recap without animation for reduced motion', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/');
  const promo = page.getByRole('complementary', { name: promoName });
  await expect(promo.getByRole('link', { name: 'Read the recap' })).toBeVisible();
  await expect(promo.getByRole('button', { name: 'Sign me up' })).toHaveCount(0);
  await expect(promo).not.toContainText('newsletter-no-email@example.com');
  expect(await promo.evaluate((card) => card.getAnimations({ subtree: true }).length)).toBe(0);
});
