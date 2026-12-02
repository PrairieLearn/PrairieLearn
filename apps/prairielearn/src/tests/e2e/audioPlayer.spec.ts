import fs from 'node:fs/promises';
import path from 'node:path';

import { dangerousFullSystemAuthz } from '../../lib/authz-data-lib.js';
import { ensureUncheckedEnrollment } from '../../models/enrollment.js';
import { syncCourse } from '../helperCourse.js';
import { getOrCreateUser } from '../utils/auth.js';

import { createTest, expect } from './fixtures.js';

const STUDENT = {
  uid: 'audio-player-e2e@example.com',
  name: 'Audio Player E2E Student',
  uin: 'E2E-AUDIO-PLAYER',
};
const test = createTest({
  authUid: STUDENT.uid,
  authName: STUDENT.name,
  authUin: STUDENT.uin,
  authEmail: STUDENT.uid,
});
const LOAD_FAILURE_STUDENT = {
  ...STUDENT,
  uid: 'audio-player-load-failure-e2e@example.com',
  uin: 'E2E-AUDIO-LOAD-FAILURE',
};
const loadFailureTest = createTest({
  authUid: LOAD_FAILURE_STUDENT.uid,
  authName: LOAD_FAILURE_STUDENT.name,
  authUin: LOAD_FAILURE_STUDENT.uin,
  authEmail: LOAD_FAILURE_STUDENT.uid,
});

function createAudio(duration: number) {
  const audio = Buffer.alloc(44 + 32000 * duration);
  audio.write('RIFF', 0);
  audio.writeUInt32LE(audio.length - 8, 4);
  audio.write('WAVEfmt ', 8);
  audio.writeUInt32LE(16, 16);
  audio.writeUInt16LE(1, 20);
  audio.writeUInt16LE(1, 22);
  audio.writeUInt32LE(16000, 24);
  audio.writeUInt32LE(32000, 28);
  audio.writeUInt16LE(2, 32);
  audio.writeUInt16LE(16, 34);
  audio.write('data', 36);
  audio.writeUInt32LE(audio.length - 44, 40);
  return audio;
}

test('restores a used play from the submission without browser storage', async ({
  page,
  testCoursePath,
  courseInstance,
}) => {
  const questionPath = path.join(testCoursePath, 'questions/addNumbers/question.html');
  const original = await fs.readFile(questionPath, 'utf8');
  const audioPath = path.join(
    testCoursePath,
    'questions/addNumbers/clientFilesQuestion/playback-test.wav',
  );

  try {
    await fs.mkdir(path.dirname(audioPath), { recursive: true });
    // A short PCM clip exercises real browser playback without slowing down the test.
    await fs.writeFile(audioPath, createAudio(0.25));
    await fs.writeFile(
      questionPath,
      `${original}
        <pl-question-panel>
          <pl-audio-player file-name="playback-test.wav" max-plays="1" label="Listening prompt"></pl-audio-player>
        </pl-question-panel>`,
    );
    await syncCourse(testCoursePath);

    // A distinct student avoids reusing variants created before the audio element was added.
    const student = await getOrCreateUser(STUDENT);
    await ensureUncheckedEnrollment({
      userId: student.id,
      courseInstance,
      authzData: dangerousFullSystemAuthz(),
      requiredRole: ['System'],
      actionDetail: 'implicit_joined',
    });

    await page.goto(`/pl/course_instance/${courseInstance.id}/assessments`);
    await page.getByRole('link', { name: 'Homework for automatic test suite' }).click();
    await page.getByRole('link', { name: 'Add two numbers' }).click();

    const play = page
      .getByRole('group', { name: 'Listening prompt', exact: true })
      .getByRole('button', { name: 'Play', exact: true });
    const exhausted = page.getByRole('paragraph').getByText('No plays left.', { exact: true });
    await play.click();
    await expect(exhausted).toBeVisible();

    await page.getByRole('textbox').fill('-1');
    await page.getByRole('button', { name: 'Save only', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Submitted answer' })).toBeVisible();
    await page.evaluate(() => localStorage.clear());
    await page.reload();
    await expect(exhausted).toBeVisible();
    await expect(play).toBeDisabled();
  } finally {
    await fs.writeFile(questionPath, original);
    await fs.rm(audioPath);
    await syncCourse(testCoursePath);
  }
});

loadFailureTest(
  'reports local and external load failures without using a play',
  async ({ page, testCoursePath, courseInstance }) => {
    const questionPath = path.join(testCoursePath, 'questions/addNumbers/question.html');
    const original = await fs.readFile(questionPath, 'utf8');
    const audioPath = path.join(
      testCoursePath,
      'questions/addNumbers/clientFilesQuestion/unavailable.wav',
    );

    try {
      await fs.mkdir(path.dirname(audioPath), { recursive: true });
      await fs.writeFile(audioPath, createAudio(0.25));
      await fs.writeFile(
        questionPath,
        `${original}
        <pl-question-panel>
          <pl-audio-player file-name="unavailable.wav" max-plays="1" label="Local recording"></pl-audio-player>
          <pl-audio-player url="https://audio.example.test/unavailable.wav" max-plays="1" label="External recording"></pl-audio-player>
        </pl-question-panel>`,
      );
      await syncCourse(testCoursePath);
      const student = await getOrCreateUser(LOAD_FAILURE_STUDENT);
      await ensureUncheckedEnrollment({
        userId: student.id,
        courseInstance,
        authzData: dangerousFullSystemAuthz(),
        requiredRole: ['System'],
        actionDetail: 'implicit_joined',
      });
      await page.route('**/unavailable.wav', (route) => route.fulfill({ status: 404 }));

      await page.goto(`/pl/course_instance/${courseInstance.id}/assessments`);
      await page.getByRole('link', { name: 'Homework for automatic test suite' }).click();
      await page.getByRole('link', { name: 'Add two numbers' }).click();

      await expect(
        page.getByText('Audio failed to load; play not used.', { exact: true }),
      ).toHaveCount(2);
      for (const label of ['Local recording', 'External recording']) {
        const play = page
          .getByRole('group', { name: label, exact: true })
          .getByRole('button', { name: 'Play', exact: true });
        await expect(play).toBeEnabled();
        await play.click();
        await expect(play).toHaveAttribute('aria-busy', 'false');
      }
      await expect(
        page.getByText('Audio failed to load; play not used.', { exact: true }),
      ).toHaveCount(2);
      await expect(page.getByText('1 play left.', { exact: true })).toHaveCount(2);
    } finally {
      await fs.writeFile(questionPath, original);
      await fs.rm(audioPath);
      await syncCourse(testCoursePath);
    }
  },
);
