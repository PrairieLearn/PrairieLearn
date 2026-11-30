import { randomUUID } from 'node:crypto';
import path from 'node:path';

import { execa } from 'execa';
import fs from 'fs-extra';
import { afterAll, afterEach, assert, beforeAll, expect, it, vi } from 'vitest';

import { config } from '../lib/config.js';
import { pullAndUpdateCourse } from '../lib/course.js';
import { features } from '../lib/features/index.js';
import { selectAssessmentQuestionByQuestionId } from '../models/assessment-question.js';
import { selectAssessmentByTid } from '../models/assessment.js';
import * as courseModel from '../models/course.js';
import { selectQuestionByQid } from '../models/question.js';
import * as courseDB from '../sync/course-db.js';

import { type CourseRepoFixture, createCourseRepoFixture } from './helperCourse.js';
import * as helperServer from './helperServer.js';
import { assertSnapshotsMatch, captureDatabaseSnapshot, syncCourseData } from './sync/util.js';

const qid = 'test/question';
const assessmentPath = 'courseInstances/Fa18/assessments/HW1/infoAssessment.json';
const secondAssessmentPath = 'courseInstances/Fa18/assessments/HW2/infoAssessment.json';
const questionPath = `questions/${qid}/info.json`;
let fixture: CourseRepoFixture;

async function pull() {
  const { jobPromise } = await pullAndUpdateCourse({
    course: await courseModel.selectCourseById('1'),
    userId: '1',
    authnUserId: '1',
  });
  return await jobPromise;
}

async function publish(files: string[]) {
  await execa('git', ['add', ...files], { cwd: fixture.courseDevDir });
  await execa('git', ['commit', '-m', 'Update course content'], { cwd: fixture.courseDevDir });
  await execa('git', ['push'], { cwd: fixture.courseDevDir });
}

async function updateJson(file: string, changes: Record<string, unknown>) {
  const absolute = path.join(fixture.courseDevDir, file);
  await fs.writeJson(absolute, { ...(await fs.readJson(absolute)), ...changes });
}

const assessment = () => selectAssessmentByTid({ course_instance_id: '1', tid: 'HW1' });

beforeAll(async () => {
  fixture = await createCourseRepoFixture({
    populateOrigin: async (origin) => {
      await fs.copy(path.join(import.meta.dirname, 'testFileEditor/courseTemplate'), origin);
      const file = path.join(origin, questionPath);
      await fs.outputJson(path.join(origin, 'questions/another/info.json'), {
        ...(await fs.readJson(file)),
        uuid: randomUUID(),
      });
      await fs.outputJson(path.join(origin, secondAssessmentPath), {
        ...(await fs.readJson(path.join(origin, assessmentPath))),
        uuid: randomUUID(),
        number: '2',
        zones: [],
      });
    },
  });
  config.fileEditorUseGit = true;
  config.chunksGenerator = true;
  await helperServer.before(fixture.courseLiveDir)();
  await features.enable('partial-course-sync');
  await pull();
});

afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
  try {
    await helperServer.after();
  } finally {
    await fs.remove(fixture.baseDir);
  }
});

it('pulls an assessment title without loading the course or its structure', async () => {
  await updateJson(assessmentPath, { title: 'Remote title' });
  await publish([assessmentPath]);

  const load = vi.spyOn(courseDB, 'loadFullCourse');
  const scoped = vi.spyOn(courseDB, 'loadAssessmentForStructureSync');
  await pull();

  expect(load).not.toHaveBeenCalled();
  expect(scoped).not.toHaveBeenCalled();
  assert.equal((await assessment()).title, 'Remote title');
});

it('pulls zones and settings together with another assessment title', async () => {
  await updateJson(assessmentPath, {
    text: 'Instructions from Git',
    zones: [
      {
        questions: [
          { id: qid, points: 10 },
          { id: 'another', points: 5 },
        ],
      },
    ],
  });
  await updateJson(secondAssessmentPath, { title: 'Second assessment from Git' });
  await publish([assessmentPath, secondAssessmentPath]);
  const load = vi.spyOn(courseDB, 'loadFullCourse');
  const scoped = vi.spyOn(courseDB, 'loadAssessmentForStructureSync');

  await pull();

  expect(load).not.toHaveBeenCalled();
  expect(scoped).toHaveBeenCalledOnce();
  const updated = await assessment();
  assert.equal(updated.text, 'Instructions from Git');
  assert.equal(
    (await selectAssessmentByTid({ course_instance_id: '1', tid: 'HW2' })).title,
    'Second assessment from Git',
  );
  const otherQuestion = await selectQuestionByQid({ course_id: '1', qid: 'another' });
  const link = await selectAssessmentQuestionByQuestionId({
    assessment_id: updated.id,
    question_id: otherQuestion.id,
  });
  assert.equal(link.max_points, 5);
});

it('applies a combined assessment edit and question grading change once', async () => {
  await updateJson(assessmentPath, { title: 'Combined title' });
  await updateJson(questionPath, { gradingMethod: 'Manual' });
  await publish([assessmentPath, questionPath]);
  const load = vi.spyOn(courseDB, 'loadFullCourse');
  const scoped = vi.spyOn(courseDB, 'loadAssessmentForStructureSync');

  await pull();

  expect(load).not.toHaveBeenCalled();
  expect(scoped).toHaveBeenCalledOnce();
  const updated = await assessment();
  assert.equal(updated.title, 'Combined title');
  const question = await selectQuestionByQid({ course_id: '1', qid });
  const link = await selectAssessmentQuestionByQuestionId({
    assessment_id: updated.id,
    question_id: question.id,
  });
  assert.equal(link.max_manual_points, 10);
  assert.equal(link.max_auto_points, 0);
  const targeted = await captureDatabaseSnapshot();
  await syncCourseData(fixture.courseLiveDir);
  assertSnapshotsMatch(targeted, await captureDatabaseSnapshot());
  await pull();
});

it('pulls a question deletion together with the expected assessment rewrite', async () => {
  const question = await selectQuestionByQid({ course_id: '1', qid: 'another' });
  await fs.remove(path.join(fixture.courseDevDir, 'questions/another'));
  await updateJson(assessmentPath, { zones: [{ questions: [{ id: qid, points: 10 }] }] });
  await publish([assessmentPath, 'questions/another']);
  const load = vi.spyOn(courseDB, 'loadFullCourse');

  await pull();

  expect(load).not.toHaveBeenCalled();
  const link = await selectAssessmentQuestionByQuestionId({
    assessment_id: (await assessment()).id,
    question_id: question.id,
  });
  assert.isNotNull(link.deleted_at);
});

it('leaves the checkpoint unchanged on failure and retries the same remote commit', async () => {
  const before = await courseModel.selectCourseById('1');
  const { title } = await assessment();
  await updateJson(assessmentPath, { title: 'Retry title' });
  await publish([assessmentPath]);
  const checkpoint = vi
    .spyOn(courseModel, 'updateCourseCommitHash')
    .mockRejectedValueOnce(new Error('Pull checkpoint failed'));

  await pull();

  assert.equal((await assessment()).title, title);
  assert.equal((await courseModel.selectCourseById('1')).commit_hash, before.commit_hash);
  checkpoint.mockRestore();
  await pull();
  assert.equal((await assessment()).title, 'Retry title');
  assert.equal(
    (await courseModel.selectCourseById('1')).commit_hash,
    await courseModel.getCourseCommitHash(fixture.courseOriginDir),
  );
});

it('recovers an assessment when a missing question is added to the remote', async () => {
  await updateJson(secondAssessmentPath, {
    zones: [{ questions: [{ id: 'missing', points: 3 }] }],
  });
  await publish([secondAssessmentPath]);
  await pull();
  const target = await selectAssessmentByTid({ course_instance_id: '1', tid: 'HW2' });
  assert.include(target.sync_errors!, 'missing');
  const addedFile = 'questions/missing/info.json';
  await fs.outputJson(path.join(fixture.courseDevDir, addedFile), {
    ...(await fs.readJson(path.join(fixture.courseDevDir, questionPath))),
    uuid: randomUUID(),
  });
  await publish([addedFile]);
  const load = vi.spyOn(courseDB, 'loadFullCourse');

  await pull();

  expect(load).not.toHaveBeenCalled();
  assert.isNull((await selectAssessmentByTid({ course_instance_id: '1', tid: 'HW2' })).sync_errors);
  const question = await selectQuestionByQid({ course_id: '1', qid: 'missing' });
  const link = await selectAssessmentQuestionByQuestionId({
    assessment_id: target.id,
    question_id: question.id,
  });
  assert.equal(link.max_points, 3);
});

it('reports a missing question through full sync when a remote deletion leaves its reference', async () => {
  await fs.remove(path.join(fixture.courseDevDir, 'questions', qid));
  await publish([`questions/${qid}`]);
  const load = vi.spyOn(courseDB, 'loadFullCourse');

  await pull();

  expect(load).toHaveBeenCalledOnce();
  assert.include((await assessment()).sync_errors!, qid);
});
