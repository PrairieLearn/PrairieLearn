import crypto from 'node:crypto';
import * as path from 'path';

import { execa } from 'execa';
import fs from 'fs-extra';
import type { ComponentProps } from 'react';
import superjson from 'superjson';
import * as tmp from 'tmp';
import { afterAll, assert, beforeAll, describe, expect, test, vi } from 'vitest';
import { z } from 'zod';

import { execute, loadSqlEquiv, queryRow } from '@prairielearn/postgres';

import { b64EncodeUnicode } from '../lib/base64-util.js';
import * as chunks from '../lib/chunks.js';
import { config } from '../lib/config.js';
import { pullAndUpdateCourse } from '../lib/course.js';
import { AlternativePoolSchema, AssessmentQuestionSchema, ZoneSchema } from '../lib/db-types.js';
import { getOriginalHash } from '../lib/editorUtil.js';
import { selectAssessmentById, selectAssessmentByShortName } from '../models/assessment.js';
import { insertCoursePermissionsByUserUid } from '../models/course-permissions.js';
import * as courseModel from '../models/course.js';
import type { AssessmentQuestionsEditor } from '../pages/instructorAssessmentQuestions/components/AssessmentEditor.js';
import {
  prepareZonesForEditor,
  serializeZonesForJson,
  stripTrackingIds,
} from '../pages/instructorAssessmentQuestions/utils/dataTransform.js';
import {
  questionDisplayName,
  toEditorMetadata,
} from '../pages/instructorAssessmentQuestions/utils/questions.js';
import type { ZoneAssessmentJsonInput } from '../schemas/infoAssessment.js';
import * as courseDB from '../sync/course-db.js';

import { fetchCheerio } from './helperClient.js';
import {
  type CourseRepoFixture,
  createCourseRepoFixture,
  syncCourse,
  updateCourseRepository,
} from './helperCourse.js';
import * as helperServer from './helperServer.js';
import { getConfiguredUser, getOrCreateUser, withUser } from './utils/auth.js';
import { withConfig } from './utils/config.js';

const sql = loadSqlEquiv(import.meta.url);

const courseTemplateDir = path.join(import.meta.dirname, 'testFileEditor', 'courseTemplate');
const baseDir = tmp.dirSync().name;
const courseOriginDir = path.join(baseDir, 'courseOrigin');
const courseLiveDir = path.join(baseDir, 'courseLive');
const courseDevDir = path.join(baseDir, 'courseDev');
const assessmentLiveDir = path.join(courseLiveDir, 'courseInstances', 'Fa18', 'assessments');
const assessmentLiveInfoPath = path.join(assessmentLiveDir, 'HW1', 'infoAssessment.json');

const siteUrl = `http://localhost:${config.serverPort}`;

describe('Editing assessment questions', { concurrent: false }, () => {
  let originalDevMode: boolean;

  /**
   * Helper function to get CSRF token and calculate orig_hash for POST requests.
   * The form with these values is only rendered client-side in edit mode,
   * so we need to extract/calculate them manually for tests.
   */
  async function getRequestData() {
    const questionsPageResponse = await fetchCheerio(
      `${siteUrl}/pl/course_instance/1/instructor/assessment/1/questions`,
    );
    const csrfToken = questionsPageResponse.$('#test_csrf_token').text();
    const origHash = (await getOriginalHash(assessmentLiveInfoPath))!;
    return { csrfToken, origHash };
  }

  beforeAll(async () => {
    await execa('git', ['-c', 'init.defaultBranch=master', 'init', '--bare', courseOriginDir], {
      cwd: '.',
      env: process.env,
    });

    await execa('git', ['clone', courseOriginDir, courseLiveDir], {
      cwd: '.',
      env: process.env,
    });

    await fs.copy(courseTemplateDir, courseLiveDir);

    const execOptions = { cwd: courseLiveDir, env: process.env };
    await execa('git', ['add', '-A'], execOptions);
    await execa('git', ['commit', '-m', 'Initial commit'], execOptions);
    await execa('git', ['push', 'origin', 'master'], execOptions);
    await execa('git', ['clone', courseOriginDir, courseDevDir], { cwd: '.', env: process.env });

    originalDevMode = config.devMode;
    config.devMode = true;

    await helperServer.before(courseLiveDir)();

    await updateCourseRepository({ courseId: '1', repository: courseOriginDir });
  });

  afterAll(async () => {
    config.devMode = originalDevMode;

    await helperServer.after();
  });

  test('access the test assessment info file', async () => {
    const assessmentInfo = JSON.parse(await fs.readFile(assessmentLiveInfoPath, 'utf8'));
    assert.equal(assessmentInfo.title, 'Homework for file editor test');
    assert.equal(assessmentInfo.zones.length, 1);
    assert.equal(assessmentInfo.zones[0].questions.length, 1);
    assert.equal(assessmentInfo.zones[0].questions[0].id, 'test/question');
  });

  test('access the assessment questions page', async () => {
    const questionsPageResponse = await fetchCheerio(
      `${siteUrl}/pl/course_instance/1/instructor/assessment/1/questions`,
    );
    assert.equal(questionsPageResponse.status, 200);
  });

  test('verify saving without changes should not modify the json', async () => {
    // Read the original file content
    const originalContent = await fs.readFile(assessmentLiveInfoPath, 'utf8');
    const originalInfo = JSON.parse(originalContent);

    // Get CSRF token and orig_hash
    const { csrfToken, origHash } = await getRequestData();

    // Submit the form with the same data
    const response = await fetch(
      `${siteUrl}/pl/course_instance/1/instructor/assessment/1/questions`,
      {
        method: 'POST',
        body: new URLSearchParams({
          __action: 'save_questions',
          __csrf_token: csrfToken,
          orig_hash: origHash,
          zones: JSON.stringify([
            {
              questions: [
                {
                  id: 'test/question',
                  points: 10,
                },
              ],
            },
          ]),
        }),
      },
    );

    assert.equal(response.status, 200);
    assert.equal(response.url, `${siteUrl}/pl/course_instance/1/instructor/assessment/1/questions`);

    // Verify the file content is unchanged (except for formatting)
    const updatedContent = await fs.readFile(assessmentLiveInfoPath, 'utf8');
    const updatedInfo = JSON.parse(updatedContent);

    assert.deepEqual(updatedInfo, originalInfo);
  });

  test('add a new question to assessment', async () => {
    const { csrfToken, origHash } = await getRequestData();

    const response = await fetch(
      `${siteUrl}/pl/course_instance/1/instructor/assessment/1/questions`,
      {
        method: 'POST',
        body: new URLSearchParams({
          __action: 'save_questions',
          __csrf_token: csrfToken,
          orig_hash: origHash,
          zones: JSON.stringify([
            {
              questions: [
                {
                  id: 'test/question',
                  points: 10,
                },
                {
                  id: 'test/question',
                  points: 5,
                },
              ],
            },
          ]),
        }),
      },
    );

    assert.equal(response.status, 200);
    // Accept either successful redirect or edit_error (changes are still saved)
    assert.match(
      response.url,
      /\/pl\/course_instance\/1\/instructor\/(assessment\/1\/questions|edit_error\/\d+)$/,
    );

    // Verify new question was added
    const assessmentInfo = JSON.parse(await fs.readFile(assessmentLiveInfoPath, 'utf8'));
    assert.equal(assessmentInfo.zones[0].questions.length, 2);
    assert.equal(assessmentInfo.zones[0].questions[0].id, 'test/question');
    assert.equal(assessmentInfo.zones[0].questions[0].points, 10);
    assert.equal(assessmentInfo.zones[0].questions[1].id, 'test/question');
    assert.equal(assessmentInfo.zones[0].questions[1].points, 5);
  });

  test('change question points', async () => {
    const { csrfToken, origHash } = await getRequestData();

    const response = await fetch(
      `${siteUrl}/pl/course_instance/1/instructor/assessment/1/questions`,
      {
        method: 'POST',
        body: new URLSearchParams({
          __action: 'save_questions',
          __csrf_token: csrfToken,
          orig_hash: origHash,
          zones: JSON.stringify([
            {
              questions: [
                {
                  id: 'test/question',
                  points: 20,
                },
                {
                  id: 'test/question',
                  points: 15,
                },
              ],
            },
          ]),
        }),
      },
    );

    assert.equal(response.status, 200);
    // Accept either successful redirect or edit_error (changes are still saved)
    assert.match(
      response.url,
      /\/pl\/course_instance\/1\/instructor\/(assessment\/1\/questions|edit_error\/\d+)$/,
    );
  });

  test('verify question points were changed', async () => {
    const assessmentInfo = JSON.parse(await fs.readFile(assessmentLiveInfoPath, 'utf8'));
    assert.equal(assessmentInfo.zones[0].questions[0].points, 20);
    assert.equal(assessmentInfo.zones[0].questions[1].points, 15);
  });

  test('remove a question from assessment', async () => {
    const { csrfToken, origHash } = await getRequestData();

    const response = await fetch(
      `${siteUrl}/pl/course_instance/1/instructor/assessment/1/questions`,
      {
        method: 'POST',
        body: new URLSearchParams({
          __action: 'save_questions',
          __csrf_token: csrfToken,
          orig_hash: origHash,
          zones: JSON.stringify([
            {
              questions: [
                {
                  id: 'test/question',
                  points: 20,
                },
              ],
            },
          ]),
        }),
      },
    );

    assert.equal(response.status, 200);
    assert.equal(response.url, `${siteUrl}/pl/course_instance/1/instructor/assessment/1/questions`);
  });

  test('verify question was removed', async () => {
    const assessmentInfo = JSON.parse(await fs.readFile(assessmentLiveInfoPath, 'utf8'));
    assert.equal(assessmentInfo.zones[0].questions.length, 1);
    assert.equal(assessmentInfo.zones[0].questions[0].id, 'test/question');
    assert.equal(assessmentInfo.zones[0].questions[0].points, 20);
  });

  test('change question points again', async () => {
    const { csrfToken, origHash } = await getRequestData();

    const response = await fetch(
      `${siteUrl}/pl/course_instance/1/instructor/assessment/1/questions`,
      {
        method: 'POST',
        body: new URLSearchParams({
          __action: 'save_questions',
          __csrf_token: csrfToken,
          orig_hash: origHash,
          zones: JSON.stringify([
            {
              questions: [
                {
                  id: 'test/question',
                  points: 25,
                },
              ],
            },
          ]),
        }),
      },
    );

    assert.equal(response.status, 200);
    assert.equal(response.url, `${siteUrl}/pl/course_instance/1/instructor/assessment/1/questions`);
  });

  test('verify question points were changed', async () => {
    const assessmentInfo = JSON.parse(await fs.readFile(assessmentLiveInfoPath, 'utf8'));
    assert.equal(assessmentInfo.zones[0].questions[0].id, 'test/question');
    assert.equal(assessmentInfo.zones[0].questions[0].points, 25);
  });

  test('add zone with title and questions', async () => {
    const { csrfToken, origHash } = await getRequestData();

    const response = await fetch(
      `${siteUrl}/pl/course_instance/1/instructor/assessment/1/questions`,
      {
        method: 'POST',
        body: new URLSearchParams({
          __action: 'save_questions',
          __csrf_token: csrfToken,
          orig_hash: origHash,
          zones: JSON.stringify([
            {
              questions: [
                {
                  id: 'test/question',
                  points: 25,
                },
              ],
            },
            {
              title: 'Zone 2',
              questions: [
                {
                  id: 'test/question',
                  points: 10,
                },
              ],
            },
          ]),
        }),
      },
    );

    assert.equal(response.status, 200);
    // Accept either successful redirect or edit_error (changes are still saved)
    assert.match(
      response.url,
      /\/pl\/course_instance\/1\/instructor\/(assessment\/1\/questions|edit_error\/\d+)$/,
    );
  });

  test('verify zone was added', async () => {
    const assessmentInfo = JSON.parse(await fs.readFile(assessmentLiveInfoPath, 'utf8'));
    assert.equal(assessmentInfo.zones.length, 2);
    assert.equal(assessmentInfo.zones[1].title, 'Zone 2');
    assert.equal(assessmentInfo.zones[1].questions.length, 1);
    assert.equal(assessmentInfo.zones[1].questions[0].id, 'test/question');
    assert.equal(assessmentInfo.zones[1].questions[0].points, 10);
  });

  test('pull and verify changes in dev repo', async () => {
    await execa('git', ['pull'], { cwd: courseDevDir, env: process.env });
    const assessmentDevInfoPath = path.join(
      courseDevDir,
      'courseInstances',
      'Fa18',
      'assessments',
      'HW1',
      'infoAssessment.json',
    );
    const assessmentDevInfo = JSON.parse(await fs.readFile(assessmentDevInfoPath, 'utf8'));
    assert.equal(assessmentDevInfo.zones.length, 2);
    assert.equal(assessmentDevInfo.zones[0].questions[0].points, 25);
    assert.equal(assessmentDevInfo.zones[1].title, 'Zone 2');
  });

  test('should not be able to submit without being an authorized user', async () => {
    const user = await getOrCreateUser({
      uid: 'viewer@example.com',
      name: 'Viewer User',
      uin: 'viewer',
      email: 'viewer@example.com',
    });
    await insertCoursePermissionsByUserUid({
      course_id: '1',
      uid: 'viewer@example.com',
      course_role: 'Viewer',
      authn_user_id: '1',
    });
    await withUser(user, async () => {
      const { csrfToken, origHash } = await getRequestData();

      const response = await fetch(
        `${siteUrl}/pl/course_instance/1/instructor/assessment/1/questions`,
        {
          method: 'POST',
          body: new URLSearchParams({
            __action: 'save_questions',
            __csrf_token: csrfToken,
            orig_hash: origHash,
            zones: JSON.stringify([
              {
                questions: [
                  {
                    id: 'test/question',
                    points: 100,
                  },
                ],
              },
            ]),
          }),
        },
      );
      assert.equal(response.status, 403);
    });
  });

  test('should not be able to submit without assessment info file', async () => {
    // Move the assessment info file to cause an error
    await fs.move(assessmentLiveInfoPath, `${assessmentLiveInfoPath}.bak`);
    try {
      const questionsPageResponse = await fetchCheerio(
        `${siteUrl}/pl/course_instance/1/instructor/assessment/1/questions`,
      );
      assert.equal(questionsPageResponse.status, 200);

      const csrfToken = questionsPageResponse.$('#test_csrf_token').text();
      // For this test, we can't calculate orig_hash normally since the file is missing
      // So we'll use a dummy hash
      const origHash = 'dummy_hash';

      const response = await fetch(
        `${siteUrl}/pl/course_instance/1/instructor/assessment/1/questions`,
        {
          method: 'POST',
          body: new URLSearchParams({
            __action: 'save_questions',
            __csrf_token: csrfToken,
            orig_hash: origHash,
            zones: JSON.stringify([
              {
                questions: [
                  {
                    id: 'test/question',
                    points: 10,
                  },
                ],
              },
            ]),
          }),
        },
      );
      assert.equal(response.status, 400);
    } finally {
      await fs.move(`${assessmentLiveInfoPath}.bak`, assessmentLiveInfoPath);
    }
  });

  test('should not be able to submit if repo assessment info file has been changed', async () => {
    const questionsPageResponse = await fetchCheerio(
      `${siteUrl}/pl/course_instance/1/instructor/assessment/1/questions`,
    );
    assert.equal(questionsPageResponse.status, 200);

    const csrfToken = questionsPageResponse.$('#test_csrf_token').text();
    // Calculate the orig_hash BEFORE we change the file
    const origContent = await fs.readFile(assessmentLiveInfoPath, 'utf8');
    const origHash = crypto
      .createHash('sha256')
      .update(b64EncodeUnicode(origContent))
      .digest('hex');

    // Now change the file
    const assessmentInfo = JSON.parse(origContent);
    const newAssessmentInfo = { ...assessmentInfo, title: 'Changed title' };
    await fs.writeFile(assessmentLiveInfoPath, JSON.stringify(newAssessmentInfo, null, 2));
    await execa('git', ['add', '-A'], { cwd: courseLiveDir, env: process.env });
    await execa('git', ['commit', '-m', 'Change assessment info'], {
      cwd: courseLiveDir,
      env: process.env,
    });
    await execa('git', ['push', 'origin', 'master'], { cwd: courseLiveDir, env: process.env });

    const response = await fetch(
      `${siteUrl}/pl/course_instance/1/instructor/assessment/1/questions`,
      {
        method: 'POST',
        body: new URLSearchParams({
          __action: 'save_questions',
          __csrf_token: csrfToken,
          orig_hash: origHash,
          zones: JSON.stringify([
            {
              questions: [
                {
                  id: 'test/question',
                  points: 10,
                },
              ],
            },
          ]),
        }),
      },
    );
    assert.equal(response.status, 200);
    assert.match(response.url, /\/pl\/course_instance\/1\/instructor\/edit_error\/\d+$/);
  });

  test('add alternative pool with multiple alternatives', async () => {
    const { csrfToken, origHash } = await getRequestData();

    const response = await fetch(
      `${siteUrl}/pl/course_instance/1/instructor/assessment/1/questions`,
      {
        method: 'POST',
        body: new URLSearchParams({
          __action: 'save_questions',
          __csrf_token: csrfToken,
          orig_hash: origHash,
          zones: JSON.stringify([
            {
              questions: [
                {
                  // numberChoose: 1 is the default and will be filtered out
                  alternatives: [
                    {
                      id: 'test/question',
                      points: 10,
                    },
                    {
                      id: 'test/question',
                      points: 15,
                    },
                  ],
                },
              ],
            },
          ]),
        }),
      },
    );

    assert.equal(response.status, 200);
    // Accept either successful redirect or edit_error (changes are still saved)
    assert.match(
      response.url,
      /\/pl\/course_instance\/1\/instructor\/(assessment\/1\/questions|edit_error\/\d+)$/,
    );
  });

  test('verify alternative pool was added', async () => {
    const assessmentInfo = JSON.parse(await fs.readFile(assessmentLiveInfoPath, 'utf8'));
    assert.equal(assessmentInfo.zones.length, 1);
    assert.equal(assessmentInfo.zones[0].questions.length, 1);
    // numberChoose defaults to 1 and may be omitted from the JSON
    assert.ok(
      assessmentInfo.zones[0].questions[0].numberChoose === 1 ||
        assessmentInfo.zones[0].questions[0].numberChoose === undefined,
    );
    assert.ok(assessmentInfo.zones[0].questions[0].alternatives);
    assert.equal(assessmentInfo.zones[0].questions[0].alternatives.length, 2);
    assert.equal(assessmentInfo.zones[0].questions[0].alternatives[0].id, 'test/question');
    assert.equal(assessmentInfo.zones[0].questions[0].alternatives[0].points, 10);
    assert.equal(assessmentInfo.zones[0].questions[0].alternatives[1].id, 'test/question');
    assert.equal(assessmentInfo.zones[0].questions[0].alternatives[1].points, 15);
  });

  test('modify alternative points in alternative pool', async () => {
    const { csrfToken, origHash } = await getRequestData();

    const response = await fetch(
      `${siteUrl}/pl/course_instance/1/instructor/assessment/1/questions`,
      {
        method: 'POST',
        body: new URLSearchParams({
          __action: 'save_questions',
          __csrf_token: csrfToken,
          orig_hash: origHash,
          zones: JSON.stringify([
            {
              questions: [
                {
                  // numberChoose: 1 is the default and will be filtered out
                  alternatives: [
                    {
                      id: 'test/question',
                      points: 20,
                    },
                    {
                      id: 'test/question',
                      points: 25,
                    },
                  ],
                },
              ],
            },
          ]),
        }),
      },
    );

    assert.equal(response.status, 200);
    // Accept either successful redirect or edit_error (changes are still saved)
    assert.match(
      response.url,
      /\/pl\/course_instance\/1\/instructor\/(assessment\/1\/questions|edit_error\/\d+)$/,
    );
  });

  test('verify alternative points were changed', async () => {
    const assessmentInfo = JSON.parse(await fs.readFile(assessmentLiveInfoPath, 'utf8'));
    assert.equal(assessmentInfo.zones[0].questions[0].alternatives[0].points, 20);
    assert.equal(assessmentInfo.zones[0].questions[0].alternatives[1].points, 25);
  });

  test('zone with maxPoints and numberChoose properties', async () => {
    const { csrfToken, origHash } = await getRequestData();

    const response = await fetch(
      `${siteUrl}/pl/course_instance/1/instructor/assessment/1/questions`,
      {
        method: 'POST',
        body: new URLSearchParams({
          __action: 'save_questions',
          __csrf_token: csrfToken,
          orig_hash: origHash,
          zones: JSON.stringify([
            {
              title: 'Test Zone',
              maxPoints: 50,
              numberChoose: 2,
              questions: [
                {
                  id: 'test/question',
                  points: 10,
                },
                {
                  id: 'test/question',
                  points: 15,
                },
                {
                  id: 'test/question',
                  points: 20,
                },
              ],
            },
          ]),
        }),
      },
    );

    assert.equal(response.status, 200);
    // Accept either successful redirect or edit_error (changes are still saved)
    assert.match(
      response.url,
      /\/pl\/course_instance\/1\/instructor\/(assessment\/1\/questions|edit_error\/\d+)$/,
    );
  });

  test('verify zone properties and questions', async () => {
    const assessmentInfo = JSON.parse(await fs.readFile(assessmentLiveInfoPath, 'utf8'));
    assert.equal(assessmentInfo.zones.length, 1);
    assert.equal(assessmentInfo.zones[0].title, 'Test Zone');
    assert.equal(assessmentInfo.zones[0].maxPoints, 50);
    assert.equal(assessmentInfo.zones[0].numberChoose, 2);
    assert.equal(assessmentInfo.zones[0].questions.length, 3);
  });

  test('default value filtering - removing default points should omit field', async () => {
    // First, set up a question with non-default points
    let requestData = await getRequestData();

    let response = await fetch(
      `${siteUrl}/pl/course_instance/1/instructor/assessment/1/questions`,
      {
        method: 'POST',
        body: new URLSearchParams({
          __action: 'save_questions',
          __csrf_token: requestData.csrfToken,
          orig_hash: requestData.origHash,
          zones: JSON.stringify([
            {
              questions: [
                {
                  id: 'test/question',
                  points: 10,
                },
              ],
            },
          ]),
        }),
      },
    );

    assert.equal(response.status, 200);

    // Verify points is present
    let assessmentInfo = JSON.parse(await fs.readFile(assessmentLiveInfoPath, 'utf8'));
    assert.equal(assessmentInfo.zones[0].questions[0].points, 10);

    // Now set points to default value (0) - it should be omitted from the JSON
    requestData = await getRequestData();

    response = await fetch(`${siteUrl}/pl/course_instance/1/instructor/assessment/1/questions`, {
      method: 'POST',
      body: new URLSearchParams({
        __action: 'save_questions',
        __csrf_token: requestData.csrfToken,
        orig_hash: requestData.origHash,
        zones: JSON.stringify([
          {
            questions: [
              {
                id: 'test/question',
                points: 0,
              },
            ],
          },
        ]),
      }),
    });

    assert.equal(response.status, 200);

    // Verify points field is omitted (or is 0 if present)
    assessmentInfo = JSON.parse(await fs.readFile(assessmentLiveInfoPath, 'utf8'));
    const points = assessmentInfo.zones[0].questions[0].points;
    assert.ok(points === undefined || points === 0, 'Points should be omitted or 0');
  });

  describe('Unavailable shared questions', () => {
    const syncedZones: ZoneAssessmentJsonInput[] = [
      {
        title: 'Shared questions',
        maxPoints: 10,
        tools: { calculator: { enabled: true, type: 'scientific' } },
        questions: [
          {
            id: '@unavailable/shared-only',
            points: 5,
            maxPoints: 10,
            comment: 'Keep this shared reference',
          },
        ],
      },
      {
        title: 'Mixed alternatives',
        questions: [
          {
            numberChoose: 1,
            points: 6,
            maxPoints: 12,
            alternatives: [
              { id: '@unavailable/mixed', points: 4, maxPoints: 8 },
              { id: 'test/question' },
            ],
          },
        ],
      },
    ];

    async function getEditorData() {
      const response = await fetchCheerio(
        `${siteUrl}/pl/course_instance/1/instructor/assessment/1/questions`,
      );
      assert.equal(response.status, 200);
      const props = superjson.parse<ComponentProps<typeof AssessmentQuestionsEditor>>(
        response
          .$('script[data-component-props][data-component="AssessmentQuestionsEditor"]')
          .text(),
      );
      return { response, props };
    }

    beforeAll(async () => {
      const assessmentInfo = await fs.readJSON(assessmentLiveInfoPath);
      assessmentInfo.zones = syncedZones;
      await fs.writeJSON(assessmentLiveInfoPath, assessmentInfo, { spaces: 2 });
      const execOptions = { cwd: courseLiveDir, env: process.env };
      await execa('git', ['add', '-A'], execOptions);
      await execa(
        'git',
        ['commit', '-m', 'Add unavailable shared question references'],
        execOptions,
      );
      await execa('git', ['push', 'origin', 'master'], execOptions);
      await withConfig({ checkSharingOnSync: false }, () => syncCourse(courseLiveDir));
    });

    test('renders shared-only zones and mixed alternative pools without their source course', async () => {
      const { response, props } = await getEditorData();

      assert.deepEqual(serializeZonesForJson(props.jsonZones), syncedZones);
      assert.equal(props.questionRows.length, 1);
      const editor = response.$('div[data-component="AssessmentQuestionsEditor"]');
      assert.include(editor.text(), '@unavailable/shared-only');
      assert.include(editor.text(), '@unavailable/mixed');
      assert.include(editor.text(), 'Unavailable locally');
      assert.lengthOf(editor.find('a[href*="/question/"]'), 1);
    });

    test('asks for a resync when a placeholder predates retained references', async () => {
      try {
        await execute(sql.clear_placeholder_reference, {
          assessment_id: '1',
          qid: '@unavailable/shared-only',
        });
        const response = await fetchCheerio(
          `${siteUrl}/pl/course_instance/1/instructor/assessment/1/questions`,
        );
        assert.equal(response.status, 200);
        assert.include(
          response.$('[role="alert"]').text(),
          'Some questions in this assessment could not be resolved. Fix any sync errors for this assessment and sync the course again.',
        );
        assert.lengthOf(response.$('[data-component="AssessmentQuestionsEditor"]'), 0);
      } finally {
        await withConfig({ checkSharingOnSync: false }, () => syncCourse(courseLiveDir));
      }

      const { props } = await getEditorData();
      assert.deepEqual(serializeZonesForJson(props.jsonZones), syncedZones);
    });

    test('preserves unavailable references and their point settings when saving another edit', async () => {
      const { props } = await getEditorData();
      const questionMetadata = Object.fromEntries(
        props.questionRows.map((row) => [
          questionDisplayName(props.course, row),
          toEditorMetadata(row),
        ]),
      );
      const zones = prepareZonesForEditor(props.jsonZones, questionMetadata);
      zones[1].title = 'Updated mixed alternatives';

      const response = await fetch(
        `${siteUrl}/pl/course_instance/1/instructor/assessment/1/questions`,
        {
          method: 'POST',
          body: new URLSearchParams({
            __action: 'save_questions',
            __csrf_token: props.csrfToken,
            orig_hash: props.origHash,
            zones: JSON.stringify(stripTrackingIds(zones)),
          }),
        },
      );
      assert.equal(response.status, 200);
      assert.equal(
        response.url,
        `${siteUrl}/pl/course_instance/1/instructor/assessment/1/questions`,
      );

      const updatedInfo = await fs.readJSON(assessmentLiveInfoPath);
      assert.deepEqual(updatedInfo.zones, [
        syncedZones[0],
        { ...syncedZones[1], title: 'Updated mixed alternatives' },
      ]);
    });
  });
});

describe('Partial sync of assessment zones', { concurrent: false }, () => {
  const assessmentFile = 'courseInstances/Fa18/assessments/HW1/infoAssessment.json';
  let fixture: CourseRepoFixture;

  beforeAll(async () => {
    fixture = await createCourseRepoFixture({
      populateOrigin: async (origin) => {
        await fs.copy(courseTemplateDir, origin);
        const question = await fs.readJson(path.join(origin, 'questions/test/question/info.json'));
        for (const qid of ['existing-alternative', 'new-alternative']) {
          await fs.outputJson(path.join(origin, 'questions', qid, 'info.json'), {
            ...question,
            uuid: crypto.randomUUID(),
            gradingMethod: 'Manual',
          });
        }
        const assessment = await fs.readJson(path.join(origin, assessmentFile));
        await fs.outputJson(
          path.join(origin, 'courseInstances/Fa18/assessments/HW2/infoAssessment.json'),
          {
            ...assessment,
            uuid: crypto.randomUUID(),
            number: '2',
          },
        );
        assessment.zones.push({ questions: [{ id: 'existing-alternative', points: 4 }] });
        await fs.writeJson(path.join(origin, assessmentFile), assessment);
      },
    });
    await helperServer.before(fixture.courseLiveDir)();
    await updateCourseRepository({ courseId: '1', repository: fixture.courseOriginDir });
  });

  afterAll(async () => {
    await helperServer.after();
    await fs.remove(fixture.baseDir);
  });

  async function pull() {
    const user = await getConfiguredUser();
    const { jobPromise } = await pullAndUpdateCourse({
      course: await courseModel.selectCourseById('1'),
      userId: user.id,
      authnUserId: user.id,
    });
    await jobPromise;
  }

  async function pushPending(key: 'title' | 'set', value: string) {
    const file = path.join(fixture.courseOriginDir, assessmentFile);
    await fs.writeJson(file, { ...(await fs.readJson(file)), [key]: value });
    await execa('git', ['commit', '-am', 'Leave assessment metadata pending'], {
      cwd: fixture.courseOriginDir,
    });
    // Reproduce a checkout that has the published change before the DB has processed it.
    await execa('git', ['pull', '--ff-only'], { cwd: fixture.courseLiveDir });
  }

  async function saveZones(assessmentId: string, zones: ZoneAssessmentJsonInput[]) {
    const url = `${siteUrl}/pl/course_instance/1/instructor/assessment/${assessmentId}/questions`;
    const page = await fetchCheerio(url);
    const result = await fetch(url, {
      method: 'POST',
      redirect: 'manual',
      body: new URLSearchParams({
        __action: 'save_questions',
        __csrf_token: page.$('#test_csrf_token').text(),
        orig_hash: (await getOriginalHash(path.join(fixture.courseLiveDir, assessmentFile)))!,
        zones: JSON.stringify(zones),
      }),
    });
    assert.equal(result.status, 302);
    return new URL(result.headers.get('location')!, siteUrl).pathname;
  }

  async function selectStructure(assessment_id: string) {
    return await queryRow(
      sql.select_structure,
      { assessment_id },
      z.object({
        zones: z.array(ZoneSchema),
        alternative_pools: z.array(AlternativePoolSchema),
        questions: z.array(AssessmentQuestionSchema),
      }),
    );
  }

  async function withPartialSync(run: () => Promise<void>) {
    await withConfig(
      {
        fileEditorUseGit: true,
        chunksGenerator: true,
        checkSharingOnSync: true,
        features: { 'question-sharing': true, 'partial-course-sync': true },
      },
      async () => {
        await pull();
        try {
          await run();
        } finally {
          vi.restoreAllMocks();
        }
      },
    );
  }

  test('preserves links when moving a question and syncs a pending title with zones', async () => {
    await withPartialSync(async () => {
      const target = await selectAssessmentByShortName({
        course_instance_id: '1',
        short_name: 'HW1',
      });
      const unrelated = await selectAssessmentByShortName({
        course_instance_id: '1',
        short_name: 'HW2',
      });
      const unrelatedBefore = await selectStructure(unrelated.id);
      const before = await selectStructure(target.id);
      await pushPending('title', 'Pending title');
      const load = vi.spyOn(courseDB, 'loadFullCourse');
      const chunk = vi.spyOn(chunks, 'prepareChunksForCourse');
      const location = await saveZones(target.id, [
        { title: 'First', questions: [{ id: 'new-alternative', points: 4 }] },
        { title: 'Second', questions: [{ alternatives: [{ id: 'test/question', points: 19 }] }] },
      ]);
      assert.equal(location, `/pl/course_instance/1/instructor/assessment/${target.id}/questions`);
      expect(load).not.toHaveBeenCalled();
      expect(chunk).not.toHaveBeenCalled();
      const after = await selectStructure(target.id);
      const moved = after.questions.find(({ id }) => id === before.questions[0].id)!;
      assert.isNull(moved.deleted_at);
      assert.equal(moved.max_auto_points, 19);
      const pool = after.alternative_pools.find(({ id }) => id === moved.alternative_pool_id)!;
      assert.equal(pool.zone_id, after.zones.find(({ number }) => number === 2)!.id);
      assert.isNotNull(after.questions.find(({ id }) => id === before.questions[1].id)!.deleted_at);
      assert.equal((await selectAssessmentById(target.id)).title, 'Pending title');
      assert.deepEqual(await selectStructure(unrelated.id), unrelatedBefore);
      assert.equal(
        (await courseModel.selectCourseById('1')).commit_hash,
        await courseModel.getCourseCommitHash(fixture.courseOriginDir),
      );

      await withConfig({ features: { ...config.features, 'partial-course-sync': false } }, pull);
      assert.deepEqual(await selectStructure(target.id), after);
    });
  });

  test('falls back to full sync when the Git diff requires a new assessment set', async () => {
    await withPartialSync(async () => {
      const target = await selectAssessmentByShortName({
        course_instance_id: '1',
        short_name: 'HW1',
      });
      await pushPending('set', 'New implicit set');
      const load = vi.spyOn(courseDB, 'loadFullCourse');
      const location = await saveZones(target.id, [
        { questions: [{ id: 'test/question', points: 11 }] },
      ]);
      assert.equal(location, `/pl/course_instance/1/instructor/assessment/${target.id}/questions`);
      expect(load).toHaveBeenCalledOnce();
      const updated = await selectAssessmentById(target.id);
      assert.notEqual(updated.assessment_set_id, target.assessment_set_id);
      const { questions } = await selectStructure(target.id);
      assert.equal(questions.find((question) => question.deleted_at === null)!.max_auto_points, 11);
    });
  });

  test('rolls back structure updates when publishing the sync checkpoint fails', async () => {
    await withPartialSync(async () => {
      const target = await selectAssessmentByShortName({
        course_instance_id: '1',
        short_name: 'HW1',
      });
      const before = await selectStructure(target.id);
      const checkpoint = (await courseModel.selectCourseById('1')).commit_hash;
      const load = vi.spyOn(courseDB, 'loadFullCourse');
      vi.spyOn(courseModel, 'publishCourseSyncState').mockRejectedValueOnce(
        new Error('Checkpoint update failed'),
      );
      const location = await saveZones(target.id, [
        { questions: [{ id: 'test/question', points: 25 }] },
      ]);
      assert.include(location, '/edit_error/');
      expect(load).not.toHaveBeenCalled();
      assert.deepEqual(await selectStructure(target.id), before);
      assert.equal((await courseModel.selectCourseById('1')).commit_hash, checkpoint);
      assert.notEqual(await courseModel.getCourseCommitHash(fixture.courseOriginDir), checkpoint);
    });
  });

  test('falls back to full sync when the Questions tab adds a missing QID', async () => {
    await withPartialSync(async () => {
      const target = await selectAssessmentByShortName({
        course_instance_id: '1',
        short_name: 'HW1',
      });
      const load = vi.spyOn(courseDB, 'loadFullCourse');
      const location = await saveZones(target.id, [
        {
          questions: [
            { id: 'test/question', points: 10 },
            { id: 'toString', points: 5 },
          ],
        },
      ]);

      assert.include(location, '/edit_error/');
      expect(load).toHaveBeenCalledOnce();
      assert.include(
        (await selectAssessmentById(target.id)).sync_errors!,
        'The following questions do not exist in this course: "toString"',
      );
    });
  });
});
