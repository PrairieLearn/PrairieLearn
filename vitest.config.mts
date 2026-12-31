import { defineConfig, mergeConfig } from 'vitest/config';

import { sharedConfig } from './vitest.shared.mts';

export default mergeConfig(
  sharedConfig,
  defineConfig({
    test: {
      projects: [
        '{apps,packages}/*/vitest.config.ts',
        // Merging needs the project name, but loading the course agent's config
        // would require installing its Workers plugin and its dependencies.
        ...(process.argv.includes('--merge-reports')
          ? [
              '!apps/course-agent/vitest.config.ts',
              { root: 'apps/course-agent', test: { name: 'course-agent' } },
            ]
          : []),
      ],
      coverage: {
        reporter: ['html', 'text-summary', 'cobertura'],
        include: ['{apps,packages}/*/src/**/*.{ts,tsx}'],
      },
    },
  }),
);
