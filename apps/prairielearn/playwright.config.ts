import { defineConfig, devices } from '@playwright/test';

// Set the NODE_ENV to 'test' for the Playwright tests.
// Certain model functions are only allowed to be called in a test environment.
process.env.NODE_ENV = 'test';

// Keep e2e databases separate from the ones Vitest uses (see `helperDb.ts`).
process.env.PL_TEST_DATABASE_NAMESPACE = 'pltest_e2e';

/**
 * See https://playwright.dev/docs/test-configuration.
 *
 * Note: Image snapshots will not work as expected since
 * we run CI in a different environment than local development.
 */
export default defineConfig({
  globalSetup: './src/tests/e2e/global-setup.ts',
  testDir: './src/tests/e2e',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  workers: process.env.CI ? 3 : undefined,
  // Retry only to collect a trace. A failure must still fail CI even if the retry passes.
  retries: process.env.CI ? 1 : 0,
  failOnFlakyTests: !!process.env.CI,
  reporter: process.env.CI
    ? [
        ['../../scripts/playwright-sharding.mts'],
        ['blob', { outputDir: 'test-results/blob-report' }],
      ]
    : 'list',
  use: {
    trace: process.env.CI ? 'on-first-retry' : 'retain-on-failure',
    screenshot: process.env.CI ? 'only-on-failure' : 'off',
  },

  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
  ],
});
