import { hash } from 'node:crypto';

import { afterAll, assert, beforeAll, describe, it } from 'vitest';

import { config } from '../lib/config.js';
import type { Assessment } from '../lib/db-types.js';
import { selectAssessmentByShortName } from '../models/assessment.js';
import { selectQuestionByQid } from '../models/question.js';

import * as helperExam from './helperExam.js';
import * as helperServer from './helperServer.js';

const siteUrl = 'http://localhost:' + config.serverPort;

async function testFile(urlPath: string, expectedContents: string) {
  const response = await fetch(urlPath);
  assert.equal(response.status, 200);

  const body = await response.text();
  assert.equal(body, expectedContents);
}

describe('Client files endpoints', () => {
  beforeAll(helperServer.before());
  afterAll(helperServer.after);

  let assessment: Assessment;
  beforeAll(async () => {
    assessment = await selectAssessmentByShortName({
      course_instance_id: '1',
      short_name: 'hw1-automaticTestSuite',
    });
  });

  // TODO: refactor this to be a function that we can call in a `before` hook.
  // Right now, this actually creates a bunch of `describe()` blocks and tests.
  helperExam.startExam({}, 'exam1-automaticTestSuite');

  describe('Legacy question files', () => {
    it('does not serve a client template for a Freeform question', async () => {
      const response = await fetch(
        `${siteUrl}/pl/course_instance/1/instance_question/1/file/question.html`,
      );
      assert.equal(response.status, 403);
    });

    it('serves the force label in the PrairieDraw figure', async () => {
      const question = await selectQuestionByQid({ course_id: '1', qid: 'prairieDrawFigure' });
      const label = hash('sha1', '$F$');
      const response = await fetch(
        `${siteUrl}/pl/course/1/question/${question.id}/preview/text/${label}.png`,
      );
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('content-type'), 'image/png');
    });

    it('serves the client template for a Calculation question', async () => {
      const response = await fetch(
        `${siteUrl}/pl/course_instance/1/instance_question/2/file/question.html`,
      );
      assert.equal(response.status, 200);
      assert.include(await response.text(), 'Define the vector');
    });

    it('returns 404 for a missing Calculation question label', async () => {
      const response = await fetch(
        `${siteUrl}/pl/course_instance/1/instance_question/2/text/missing.png`,
      );
      assert.equal(response.status, 404);
    });
  });

  describe('clientFilesCourse', () => {
    it('works for instructor course instance URL', async () => {
      await testFile(
        `${siteUrl}/pl/course_instance/1/instructor/clientFilesCourse/data.txt`,
        'This data is specific to the course.',
      );
    });

    it('works for instructor assessment URL', async () => {
      await testFile(
        `${siteUrl}/pl/course_instance/1/instructor/assessment/${assessment.id}/clientFilesCourse/data.txt`,
        'This data is specific to the course.',
      );
    });

    it('works for instructor course question URL', async () => {
      await testFile(
        `${siteUrl}/pl/course/1/question/1/clientFilesCourse/data.txt`,
        'This data is specific to the course.',
      );
    });

    it('works for instructor course instance question URL', async () => {
      await testFile(
        `${siteUrl}/pl/course_instance/1/instructor/question/1/clientFilesCourse/data.txt`,
        'This data is specific to the course.',
      );
    });

    it('works for instructor instance question URL', async () => {
      await testFile(
        `${siteUrl}/pl/course_instance/1/instructor/instance_question/1/clientFilesCourse/data.txt`,
        'This data is specific to the course.',
      );
    });

    it('works for course URL', async () => {
      await testFile(
        `${siteUrl}/pl/course/1/clientFilesCourse/data.txt`,
        'This data is specific to the course.',
      );
    });

    it('works for course instance URL', async () => {
      await testFile(
        `${siteUrl}/pl/course_instance/1/clientFilesCourse/data.txt`,
        'This data is specific to the course.',
      );
    });

    it('works for assessment URL', async () => {
      await testFile(
        `${siteUrl}/pl/course_instance/1/assessment/${assessment.id}/clientFilesCourse/data.txt`,
        'This data is specific to the course.',
      );
    });

    it('works for instance question URL', async () => {
      await testFile(
        `${siteUrl}/pl/course_instance/1/instance_question/1/clientFilesCourse/data.txt`,
        'This data is specific to the course.',
      );
    });
  });

  describe('clientFilesCourseInstance', () => {
    it('works for instructor course instance URL', async () => {
      await testFile(
        `${siteUrl}/pl/course_instance/1/instructor/clientFilesCourseInstance/data.txt`,
        'This data is specific to the course instance.',
      );
    });

    it('works for instructor assessment URL', async () => {
      await testFile(
        `${siteUrl}/pl/course_instance/1/instructor/assessment/${assessment.id}/clientFilesCourseInstance/data.txt`,
        'This data is specific to the course instance.',
      );
    });

    it('works for course instance URL', async () => {
      await testFile(
        `${siteUrl}/pl/course_instance/1/clientFilesCourseInstance/data.txt`,
        'This data is specific to the course instance.',
      );
    });

    it('works for assessment URL', async () => {
      await testFile(
        `${siteUrl}/pl/course_instance/1/assessment/${assessment.id}/clientFilesCourseInstance/data.txt`,
        'This data is specific to the course instance.',
      );
    });
  });
});
