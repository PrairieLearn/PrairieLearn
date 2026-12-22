import path from 'node:path';

import fs from 'fs-extra';
import * as tmp from 'tmp-promise';
import { afterAll, assert, beforeAll, describe, it } from 'vitest';
import { z } from 'zod';

import { loadSqlEquiv, queryRow, queryScalar } from '@prairielearn/postgres';

import { config } from '../lib/config.js';
import { GradingJobSchema } from '../lib/db-types.js';
import { saveAndGradeSubmission } from '../lib/grading.js';
import { TEST_COURSE_PATH } from '../lib/paths.js';
import { ensureVariant } from '../lib/question-variant.js';
import { selectCourseById } from '../models/course.js';
import { selectQuestionByQid } from '../models/question.js';
import { selectSubmissionById } from '../models/submission.js';

import * as helperServer from './helperServer.js';
import { getConfiguredUser } from './utils/auth.js';

const sql = loadSqlEquiv(import.meta.url);

async function generateVariant(qid: string) {
  const course = await selectCourseById('1');
  const question = await selectQuestionByQid({ course_id: course.id, qid });
  const user = await getConfiguredUser();
  const variant = await ensureVariant({
    question_id: question.id,
    instance_question_id: null,
    user_id: user.id,
    authn_user_id: user.id,
    course_instance: null,
    variant_course: course,
    question_course: course,
    options: {},
    require_open: true,
    client_fingerprint_id: null,
  });
  return { course, question, user, variant };
}

describe('Legacy question files', () => {
  let courseDir: string;

  beforeAll(async () => {
    const copy = await tmp.dir({ unsafeCleanup: true });
    courseDir = copy.path;
    await fs.copy(TEST_COURSE_PATH, courseDir);
    await fs.unlink(path.join(courseDir, 'questions/addVectors/client.js'));
    const infoPath = path.join(courseDir, 'questions/fossilFuelsRadio/info.json');
    await fs.writeJson(infoPath, { ...(await fs.readJson(infoPath)), template: 'missingTemplate' });
    await helperServer.before(courseDir)();
    return copy.cleanup;
  });
  afterAll(helperServer.after);

  it('reports a missing template during generation', async () => {
    const { variant } = await generateVariant('fossilFuelsRadio');
    assert.isTrue(variant.broken);
    const message = await queryScalar(sql.course_issue, { variant_id: variant.id }, z.string());
    assert.include(message, 'missingTemplate');
  });

  it.each([
    ['addVectors', 404],
    ['fossilFuelsRadio', 404],
    ['v2checkbox', 200],
  ] as const)('serves /file/client.js for %s with status %i', async (qid, status) => {
    const question = await selectQuestionByQid({ course_id: '1', qid });
    const response = await fetch(
      `http://localhost:${config.serverPort}/pl/course/1/question/${question.id}/file/client.js`,
    );
    assert.equal(response.status, status);
  });

  it('finishes grading as ungradable if server.js disappears after generation', async () => {
    const { course, question, user, variant } = await generateVariant('addVectors');
    assert.isFalse(variant.broken);
    await fs.unlink(path.join(courseDir, 'questions/addVectors/server.js'));

    const submission_id = await saveAndGradeSubmission(
      { variant_id: variant.id, user_id: user.id, auth_user_id: user.id, submitted_answer: {} },
      variant,
      question,
      course,
      true,
      true,
    );
    const submission = await selectSubmissionById({ submission_id });
    assert.isTrue(submission.broken);
    assert.isFalse(submission.gradable);
    const job = await queryRow(sql.grading_job, { submission_id }, GradingJobSchema);
    assert.isNotNull(job.graded_at);
    assert.isFalse(job.gradable);
    const message = await queryScalar(sql.course_issue, { variant_id: variant.id }, z.string());
    assert.include(message, 'server.js');
  });
});
