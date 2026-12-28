import { afterEach, expect, it, vi } from 'vitest';

import { withConfig } from '../../../tests/utils/config.js';

import { getCourseAgentReviewSnapshot } from './client.js';

afterEach(() => vi.restoreAllMocks());

function load(body: Buffer) {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(new Uint8Array(body)));
  return withConfig(
    { courseAgentServiceUrl: 'http://agent.test', courseAgentServiceToken: ['token'] },
    () => getCourseAgentReviewSnapshot('conversation', 'review'),
  );
}

it('splits a review into its files, and refuses one that was cut short', async () => {
  // Contents can hold any bytes, including the newline that ends the list of files.
  const image = Buffer.from([0x89, 0x0a, 0x00, 0xff]);
  const list = {
    type: 'local',
    additions: [
      { path: 'image.png', size: image.length },
      { path: 'empty.html', size: 0 },
      { path: 'question.html', size: 4 },
    ],
    deletions: [{ path: 'old.html' }],
  };
  const body = Buffer.concat([
    Buffer.from(`${JSON.stringify(list)}\n`),
    image,
    Buffer.from('text'),
  ]);
  expect(await load(body)).toEqual({
    snapshot: list,
    contents: new Map([
      ['image.png', image],
      ['empty.html', Buffer.alloc(0)],
      ['question.html', Buffer.from('text')],
    ]),
  });
  await expect(load(body.subarray(0, -1))).rejects.toThrow('incomplete');
});
