import { readFileSync, writeFileSync } from 'node:fs';

const durations: Record<string, number> = process.env.TEST_DURATIONS_FILE
  ? JSON.parse(readFileSync(process.env.TEST_DURATIONS_FILE, 'utf8'))
  : {};

// Assign whole files longest-first. Discovery order can differ across runners,
// so even ties must be broken the same way on every shard.
export function selectShard<T>(
  files: T[],
  index: number,
  count: number,
  nameOf: (file: T) => string,
  estimate: (file: T) => number,
): T[] {
  const known = Object.values(durations).sort((a, b) => a - b);
  const median = known[Math.floor(known.length / 2)];
  const weighted = files.map((file) => {
    const name = nameOf(file);
    // Estimate only on a cold cache. New files otherwise get the median time.
    const weight = durations[name] ?? median ?? estimate(file);
    return { file, name, weight };
  });
  weighted.sort((a, b) => b.weight - a.weight || a.name.localeCompare(b.name));

  const loads = Array.from({ length: count }, () => 0);
  const selected: T[] = [];
  for (const { file, weight } of weighted) {
    const shard = loads.indexOf(Math.min(...loads));
    loads[shard] += weight;
    if (shard === index - 1) selected.push(file);
  }
  return selected;
}

// Smooth out runner-to-runner variation, dropping files that no longer exist.
export function saveDurations(suite: 'vitest' | 'playwright', measurements: Map<string, number>) {
  const next: Record<string, number> = {};
  for (const [name, ms] of measurements) {
    next[name] = Math.max(1, Math.round(((durations[name] ?? ms) + ms) / 2));
  }
  writeFileSync(`${suite}-durations.json`, JSON.stringify(next));
}
