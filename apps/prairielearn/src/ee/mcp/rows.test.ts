import { assert, describe, it } from 'vitest';

import { collectRows } from './rows.js';

async function* rows(count: number) {
  for (let i = 0; i < count; i++) yield { i };
}

describe('collectRows', () => {
  // Each row is `{"i":0}` and a newline: 8 characters.
  it('returns every row that fits', async () => {
    assert.deepEqual(await collectRows(rows(3), 24), {
      lines: ['{"i":0}', '{"i":1}', '{"i":2}'],
      full: false,
    });
  });

  it('stops before the row that would not fit', async () => {
    assert.deepEqual(await collectRows(rows(3), 23), {
      lines: ['{"i":0}', '{"i":1}'],
      full: true,
    });
  });
});
