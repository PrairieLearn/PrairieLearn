import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    name: '@prairielearn/audio-player',
    dir: `${import.meta.dirname}/src`,
    coverage: {
      reporter: ['html', 'text-summary', 'cobertura'],
      include: ['src/**/*.ts'],
    },
  },
});
