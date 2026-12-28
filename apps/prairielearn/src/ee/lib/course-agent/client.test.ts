import { afterEach, expect, it, vi } from 'vitest';

import { withConfig } from '../../../tests/utils/config.js';

import { downloadCourseAgentReview } from './client.js';

afterEach(() => vi.restoreAllMocks());

function download(body: Buffer) {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(new Uint8Array(body)));
  return withConfig(
    { courseAgentServiceUrl: 'http://agent.test', courseAgentServiceToken: ['token'] },
    () => downloadCourseAgentReview('conversation', 'review'),
  );
}

it('separates the files of a review, and refuses a review that was cut short', async () => {
  // Contents can hold any bytes, including the newline that ends the list of files.
  const contents = new Map([
    ['image.png', Buffer.from([0x89, 0x0a, 0x00, 0xff])],
    ['empty.html', Buffer.alloc(0)],
    ['question.html', Buffer.from('text')],
  ]);
  const snapshot = {
    type: 'local',
    additions: [...contents].map(([path, data]) => ({ path, size: data.length })),
    deletions: [{ path: 'old.html' }],
  };
  const body = Buffer.concat([Buffer.from(`${JSON.stringify(snapshot)}\n`), ...contents.values()]);
  expect(await download(body)).toEqual({ snapshot, contents });
  await expect(download(body.subarray(0, -1))).rejects.toThrow('incomplete');
});
