import type { FullConfig, Reporter, Suite, TestRun } from '@playwright/test/reporter';

import { saveDurations, selectShard } from './test-sharding.mjs';

export default class ShardReporter implements Reporter {
  private files: Suite[] = [];

  async preprocess({
    config,
    suite,
    testRun,
  }: {
    config: FullConfig;
    suite: Suite;
    testRun: TestRun;
  }) {
    if (!config.shard) return;

    const files = suite.suites.flatMap((project) => project.suites);
    const selected = new Set(
      selectShard(
        files,
        config.shard.current,
        config.shard.total,
        (file) => file.title,
        (file) => file.allTests().length,
      ),
    );
    testRun.skipSharding();
    for (const file of files) {
      if (!selected.has(file)) testRun.exclude(file);
    }
  }

  onBegin(_config: FullConfig, suite: Suite) {
    if (process.env.SAVE_TEST_DURATIONS) {
      this.files = suite.suites.flatMap((project) => project.suites);
    }
  }

  onEnd() {
    if (!process.env.SAVE_TEST_DURATIONS) return;

    const measurements = new Map<string, number>();
    for (const file of this.files) {
      // File suite titles are relative to testDir, including in merged reports.
      const ms = file
        .allTests()
        .flatMap((test) => test.results)
        .reduce((sum, result) => sum + result.duration, 0);
      measurements.set(file.title, (measurements.get(file.title) ?? 0) + ms);
    }
    saveDurations('playwright', measurements);
  }
}
