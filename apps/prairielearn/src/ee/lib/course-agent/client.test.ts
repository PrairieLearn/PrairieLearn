import { randomBytes } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buffer } from 'node:stream/consumers';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { withConfig } from '../../../tests/utils/config.js';

import { downloadCourseAgentReview } from './client.js';

let courseAgentTemporaryDirectory: string;
beforeEach(async () => {
  courseAgentTemporaryDirectory = await mkdtemp(path.join(tmpdir(), 'pl-download-review-'));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(courseAgentTemporaryDirectory, { recursive: true });
});

function download(body: Buffer) {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(new Uint8Array(body)));
  return withConfig(
    {
      courseAgentServiceUrl: 'http://agent.test',
      courseAgentServiceToken: ['token'],
      courseAgentTemporaryDirectory,
    },
    () => downloadCourseAgentReview('conversation', 'review'),
  );
}

// Contents can hold any bytes, including the newline that ends the list of files.
const image = Buffer.concat([Buffer.from([0x89, 0x0a, 0x00, 0xff]), randomBytes(1024 * 1024)]);
const list = {
  type: 'local',
  additions: [
    { path: 'image.png', size: image.length },
    { path: 'empty.html', size: 0 },
    { path: 'question.html', size: 4 },
  ],
  deletions: [{ path: 'old.html' }],
};
const body = Buffer.concat([Buffer.from(`${JSON.stringify(list)}\n`), image, Buffer.from('text')]);

it('reads the files of a review as often as needed, until it is closed', async () => {
  const review = await download(body);
  expect(review.snapshot).toEqual(list);
  // A save whose first push fails reads every file again.
  for (let attempt = 0; attempt < 2; attempt++) {
    expect(await buffer(review.readAddition('question.html'))).toEqual(Buffer.from('text'));
    expect(await buffer(review.readAddition('image.png'))).toEqual(image);
    expect(await buffer(review.readAddition('empty.html'))).toEqual(Buffer.alloc(0));
  }
  await review.close();
  await expect(buffer(review.readAddition('image.png'))).rejects.toThrow();
});

it('leaves no file behind if PrairieLearn stops while a review is open', async () => {
  const review = await download(body);
  expect(await readdir(courseAgentTemporaryDirectory)).toEqual([]);
  await review.close();
});

it('refuses a review whose download was cut short', async () => {
  await expect(download(body.subarray(0, -1))).rejects.toThrow('incomplete');
});
