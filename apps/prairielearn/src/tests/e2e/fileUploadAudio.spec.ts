import fs from 'node:fs/promises';
import path from 'node:path';

import type { Page } from '@playwright/test';

import { selectQuestionByQid } from '../../models/question.js';

import { expect, test } from './fixtures.js';

async function uploadFiles(
  page: Page,
  files: { name: string; mimeType: string; buffer: Buffer }[],
) {
  const choosing = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: /^Drop files here or click to upload/ }).click();
  await (await choosing).setFiles(files);
}

test('plays uploads without tracking and restores the submitted recording', async ({
  page,
  courseInstance,
  testCoursePath,
}, testInfo) => {
  const question = await selectQuestionByQid({
    qid: 'manualGrade/codeUpload',
    course_id: courseInstance.course_id,
  });
  await page.goto(
    `/pl/course_instance/${courseInstance.id}/instructor/question/${question.id}/preview`,
  );
  const sample = await fs.readFile(
    path.join(testCoursePath, 'questions/audioPlayer/clientFilesQuestion/playback-test.wav'),
  );
  // Extend the PCM fixture so playback survives file-list updates and seeking.
  const recording = Buffer.concat([
    sample.subarray(0, 44),
    ...Array.from({ length: 80 }, () => sample.subarray(44)),
  ]);
  recording.writeUInt32LE(recording.length - 8, 4);
  recording.writeUInt32LE(recording.length - 44, 40);
  const audioFile = {
    name: 'recording.WAV',
    mimeType: 'application/octet-stream',
    buffer: recording,
  };
  await uploadFiles(page, [
    { name: 'fib.py', mimeType: 'text/plain', buffer: Buffer.from('def fib(n): return n') },
    audioFile,
  ]);
  const row = page.getByRole('listitem').filter({ hasText: audioFile.name });
  const controls = row.getByRole('group', { name: audioFile.name, exact: true });
  const media = row.locator('audio');
  await expect(controls).toBeVisible();
  await expect
    .poll(() => media.evaluate((audio) => (audio as HTMLAudioElement).duration))
    .toBeGreaterThan(5);
  await controls.getByRole('button', { name: 'Play', exact: true }).click();
  await expect
    .poll(() => media.evaluate((audio) => (audio as HTMLAudioElement).paused))
    .toBe(false);
  const originalSource = await media.getAttribute('src');
  await uploadFiles(page, [
    { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('Unrelated file') },
  ]);
  await expect(page.getByText('Unrelated file', { exact: true })).toBeVisible();
  await expect(media).toHaveAttribute('src', originalSource!);
  await expect
    .poll(() => media.evaluate((audio) => (audio as HTMLAudioElement).paused))
    .toBe(false);
  await row.getByRole('button', { name: 'Hide preview' }).click();
  await expect.poll(() => media.evaluate((audio) => (audio as HTMLAudioElement).paused)).toBe(true);
  await expect(controls).toBeHidden();
  await row.getByRole('button', { name: 'Show preview' }).click();
  await expect(controls).toBeVisible();
  await controls.getByRole('button', { name: 'Forward 5 seconds' }).click();
  await expect
    .poll(() => media.evaluate((audio) => (audio as HTMLAudioElement).currentTime))
    .toBeGreaterThanOrEqual(5);
  await controls.getByRole('button', { name: 'Play', exact: true }).click();
  await controls.getByRole('button', { name: 'Pause', exact: true }).click();
  await expect(page.locator('input[name^="_pl_audio_player_plays_"]')).toHaveCount(0);
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Submitted answer' })).toBeVisible();
  await page.reload();
  await expect(controls).toBeVisible();
  await expect
    .poll(() => media.evaluate((audio) => (audio as HTMLAudioElement).duration))
    .toBeGreaterThan(5);
  const submissionUrl = await page
    .locator('.pl-file-upload-container')
    .getAttribute('data-submission-files-url');
  const download = await page.request.get(`${submissionUrl}/${audioFile.name}`);
  expect(download.ok()).toBe(true);
  expect(await download.body()).toEqual(recording);
  await row.scrollIntoViewIfNeeded();
  await page.screenshot({ path: testInfo.outputPath('audio-upload-desktop.png') });
  await page.setViewportSize({ width: 375, height: 812 });
  await expect(controls.getByRole('button', { name: 'Play', exact: true })).toBeVisible();
  await row.scrollIntoViewIfNeeded();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
  await page.screenshot({ path: testInfo.outputPath('audio-upload-mobile.png') });
  await page.setViewportSize({ width: 1280, height: 900 });
  const restoredSource = await media.getAttribute('src');
  const replacement = Buffer.from(recording);
  replacement[replacement.length - 1] ^= 1;
  await uploadFiles(page, [{ ...audioFile, buffer: replacement }]);
  await expect(media).not.toHaveAttribute('src', restoredSource!);
  await expect
    .poll(() => media.evaluate((audio) => (audio as HTMLAudioElement).duration))
    .toBeGreaterThan(5);
  await row.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(controls).toHaveCount(0);
});

test('keeps an unplayable audio upload available for download and submission', async ({
  page,
  courseInstance,
}) => {
  const question = await selectQuestionByQid({
    qid: 'manualGrade/codeUpload',
    course_id: courseInstance.course_id,
  });
  await page.goto(
    `/pl/course_instance/${courseInstance.id}/instructor/question/${question.id}/preview`,
  );
  const invalidAudio = Buffer.from([0, 1, 2, 3, 4]);
  await uploadFiles(page, [
    { name: 'fib.py', mimeType: 'text/plain', buffer: Buffer.from('def fib(n): return n') },
    { name: 'broken.mp3', mimeType: 'audio/mpeg', buffer: invalidAudio },
  ]);
  const row = page
    .getByRole('listitem')
    .filter({ has: page.getByRole('group', { name: 'broken.mp3', exact: true }) });
  await expect(
    row.getByText('Audio preview unavailable. Download the file to open it.'),
  ).toBeVisible();
  await expect(row.getByRole('link', { name: 'Download', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Submitted answer' })).toBeVisible();
  const submissionUrl = await page
    .locator('.pl-file-upload-container')
    .getAttribute('data-submission-files-url');
  const download = await page.request.get(`${submissionUrl}/broken.mp3`);
  expect(await download.body()).toEqual(invalidAudio);
});
