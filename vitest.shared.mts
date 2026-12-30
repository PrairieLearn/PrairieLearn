import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import ignore from 'ignore';
import { defineConfig } from 'vitest/config';
import { BaseSequencer, type Reporter, type TestSpecification } from 'vitest/node';

import { saveDurations, selectShard } from './scripts/test-sharding.mts';

// Save repository root, for running in any directory
const repoRoot = dirname(fileURLToPath(import.meta.url));

// Loads and parses the gitignore file using the ignore package,
// which already handles directories, nested paths and edge cases
// using the same rules Git uses.
const gitignore = ignore();
const gitignorePath = resolve(repoRoot, '.gitignore');
if (existsSync(gitignorePath)) {
  gitignore.add(readFileSync(gitignorePath, 'utf8'));
}

// These two files parallelize internally across all CPUs. Run them sequentially
// on one shard so they don't compete with other workers.
const exampleTests = new Set([
  'apps/prairielearn/src/tests/exampleCourseQuestionsComplete.test.ts',
  'apps/prairielearn/src/tests/exampleCourseQuestions.test.ts',
]);

class CustomSequencer extends BaseSequencer {
  async sort(files: TestSpecification[]) {
    if (!this.ctx.config.shard) return super.sort(files);

    // Vitest can reuse a worker only when the next file belongs to the same
    // project. Preserve the longest-first order within each project.
    return [...Map.groupBy(files, (file) => file.project).values()].flat();
  }

  async shard(files: TestSpecification[]) {
    const { index, count } = this.ctx.config.shard!;
    if (count === 1) return files;
    const isExample = (file: TestSpecification) =>
      exampleTests.has(relative(repoRoot, file.moduleId));
    if (index === 1) return files.filter(isExample);
    return selectShard(
      files.filter((file) => !isExample(file)),
      index - 1,
      count - 1,
      (file) => relative(repoRoot, file.moduleId),
      (file) => statSync(file.moduleId).size,
    );
  }
}

const durationReporter: Reporter = {
  onTestRunEnd(modules) {
    const measurements = new Map<string, number>();
    for (const module of modules) {
      const { duration, collectDuration } = module.diagnostic();
      measurements.set(relative(repoRoot, module.moduleId), duration + collectDuration);
    }
    saveDurations('vitest', measurements);
  },
};

export const sharedConfig = defineConfig({
  test: {
    isolate: false,
    sequence: {
      sequencer: CustomSequencer,
    },
    reporters: process.env.GITHUB_ACTIONS
      ? [
          'default',
          ...(process.env.SAVE_TEST_DURATIONS ? [durationReporter] : []),
          ...(process.env.SHARDED_TESTS ? ['blob'] : []),
          [
            'github-actions',
            {
              onWritePath(path: string) {
                // GitHub expects that when formatting an error message, the filename is relative to the project root.
                // Since we run in a Docker container for CI, we need to ensure that the filename matches what GitHub expects.
                // https://docs.github.com/en/actions/using-workflows/workflow-commands-for-github-actions#setting-an-error-message
                return path.replace(/^\/PrairieLearn\//, '');
              },
            },
          ],
        ]
      : ['default'],
  },
  server: {
    watch: {
      // The file-watching system calls this function for every file change.
      // Returning true means "ignore this file".
      ignored: (filePath: string) => {
        // Absolute paths need to be converted to relative paths,
        // because .gitignore rules are evaluated relative to the root.
        const relativePath = relative(repoRoot, filePath);

        // relative() can return an empty string, causing an error
        // if passed as an argument to the ignores function, so this case
        // should be short-circuited.
        if (!relativePath || relativePath.startsWith('..')) {
          return false;
        }

        return gitignore.ignores(relativePath);
      },
    },
  },
});
