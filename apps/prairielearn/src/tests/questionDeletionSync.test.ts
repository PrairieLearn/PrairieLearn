import { randomUUID } from 'node:crypto';
import path from 'node:path';

import { execa } from 'execa';
import fs from 'fs-extra';
import { afterAll, afterEach, aroundAll, assert, beforeAll, expect, it, vi } from 'vitest';

import * as chunks from '../lib/chunks.js';
import { pullAndUpdateCourse } from '../lib/course.js';
import { ChunkSchema } from '../lib/db-types.js';
import { QuestionDeleteEditor } from '../lib/editors.js';
import { features } from '../lib/features/index.js';
import { selectAssessmentByShortName } from '../models/assessment.js';
import * as courseModel from '../models/course.js';
import { getCourseCommitHash, selectCourseById } from '../models/course.js';
import {
  selectQuestionById,
  selectQuestionByQid,
  selectQuestionByUuid,
} from '../models/question.js';
import { selectUserById } from '../models/user.js';
import * as courseDB from '../sync/course-db.js';

import { type CourseRepoFixture, createCourseRepoFixture } from './helperCourse.js';
import * as helperServer from './helperServer.js';
import {
  assertSnapshotsMatch,
  captureDatabaseSnapshot,
  dumpTableWithSchema,
  syncCourseData,
} from './sync/util.js';
import { withConfig } from './utils/config.js';

let fixture: CourseRepoFixture;
const assessmentsPath = 'courseInstances/Fa18/assessments';

async function syncRemote() {
  const { jobPromise } = await pullAndUpdateCourse({
    course: await selectCourseById('1'),
    userId: '1',
    authnUserId: '1',
  });
  return await jobPromise;
}

async function prepareDeletion(qids: string[]) {
  const course = await selectCourseById('1');
  const user = await selectUserById('1');
  const questions = await Promise.all(
    qids.map((qid) => selectQuestionByQid({ course_id: course.id, qid })),
  );
  const editor = new QuestionDeleteEditor({
    locals: { course, user, authz_data: { has_course_permission_edit: true, authn_user: user } },
    questions,
  });
  const job = await editor.prepareServerJob();
  return { course, questions, editor, job };
}

aroundAll((runSuite) =>
  withConfig(
    { fileEditorUseGit: true, chunksGenerator: true, checkSharingOnSync: false },
    runSuite,
  ),
);
beforeAll(async () => {
  fixture = await createCourseRepoFixture({
    populateOrigin: async (origin) => {
      await fs.copy(path.join(import.meta.dirname, 'testFileEditor/courseTemplate'), origin);
      const question = await fs.readJson(path.join(origin, 'questions/test/question/info.json'));
      for (const qid of ['unlinked', 'batch-a', 'batch-b', 'retry', 'replacement', 'pending']) {
        await fs.outputJson(path.join(origin, 'questions', qid, 'info.json'), {
          ...question,
          uuid: randomUUID(),
        });
      }
      await fs.outputJson(path.join(origin, 'questions/catalog/info.json'), {
        ...question,
        uuid: randomUUID(),
        tags: ['only-used-by-deleted-question'],
      });
      const hw1 = path.join(origin, assessmentsPath, 'HW1/infoAssessment.json');
      const assessment = await fs.readJson(hw1);
      await fs.writeJson(hw1, {
        ...assessment,
        zones: [
          { questions: [{ id: 'batch-a', points: 1 }] },
          {
            numberChoose: 2,
            questions: [
              {
                alternatives: [
                  { id: 'batch-b', points: 1 },
                  { id: 'test/question', points: 1 },
                ],
              },
            ],
          },
        ],
      });
      await fs.outputJson(path.join(origin, assessmentsPath, 'retry/infoAssessment.json'), {
        ...assessment,
        uuid: randomUUID(),
        number: '2',
        zones: [
          {
            questions: [
              { id: 'retry', points: 1 },
              { id: 'test/question', points: 2 },
            ],
          },
        ],
      });
      await fs.outputJson(path.join(origin, assessmentsPath, 'pending/infoAssessment.json'), {
        ...assessment,
        uuid: randomUUID(),
        number: '3',
        zones: [
          {
            questions: [
              { id: 'pending', points: 1 },
              { id: 'test/question', points: 2 },
            ],
          },
        ],
      });
    },
  });
  await helperServer.before(fixture.courseLiveDir)();
  await features.enable('partial-course-sync');
  await syncRemote();
});

afterEach(() => vi.restoreAllMocks());

afterAll(async () => {
  try {
    await helperServer.after();
  } finally {
    await fs.remove(fixture.baseDir);
  }
});

it('retires the chunk of an unlinked question without loading the course', async () => {
  const {
    course,
    questions: [question],
    editor,
    job,
  } = await prepareDeletion(['unlinked']);
  const currentChunks = await chunks.selectChunksForCourse(course.id);
  const load = vi.spyOn(courseDB, 'loadFullCourse');
  const scoped = vi.spyOn(courseDB, 'validateAssessmentForStructureSync');
  await editor.executeWithServerJob(job);

  expect(load).not.toHaveBeenCalled();
  expect(scoped).not.toHaveBeenCalled();
  assert.isNotNull((await selectQuestionById(question.id)).deleted_at);
  assert.isFalse(await fs.pathExists(path.join(fixture.courseOriginDir, 'questions/unlinked')));
  assert.deepEqual(
    await chunks.selectChunksForCourse(course.id),
    currentChunks.filter((chunk) => chunk.question_id !== question.id),
  );
  assert.equal(
    (await selectCourseById(course.id)).commit_hash,
    await getCourseCommitHash(fixture.courseOriginDir),
  );
});

it('syncs a batch and its shared assessment once, with parity to full sync', async () => {
  const { course, questions, editor, job } = await prepareDeletion(['batch-a', 'batch-b']);
  const assessment = await selectAssessmentByShortName({
    course_instance_id: '1',
    short_name: 'HW1',
  });
  const previous = await captureDatabaseSnapshot();
  const survivingLink = previous.assessmentQuestions.find(
    (link) =>
      link.assessment_id === assessment.id && !questions.some(({ id }) => id === link.question_id),
  )!;
  const load = vi.spyOn(courseDB, 'loadFullCourse');
  const scoped = vi.spyOn(courseDB, 'validateAssessmentForStructureSync');
  await editor.executeWithServerJob(job);

  expect(load).not.toHaveBeenCalled();
  expect(scoped).toHaveBeenCalledOnce();
  const current = await captureDatabaseSnapshot();
  assert.include(
    current.assessments.find(({ id }) => id === assessment.id)!.sync_warnings!,
    'exceeds the number of questions',
  );
  const links = current.assessmentQuestions.filter((link) => link.assessment_id === assessment.id);
  assert.deepEqual(
    links.filter((link) => link.deleted_at === null).map(({ id }) => id),
    [survivingLink.id],
  );
  assert.lengthOf(
    current.zones.filter(({ assessment_id }) => assessment_id === assessment.id),
    1,
  );
  for (const question of questions) {
    assert.isNotNull((await selectQuestionById(question.id)).deleted_at);
    assert.isFalse(
      await fs.pathExists(path.join(fixture.courseOriginDir, 'questions', question.qid!)),
    );
  }
  await syncCourseData(course.path);
  assertSnapshotsMatch(current, await captureDatabaseSnapshot());
  await syncRemote();
});

it('rolls back the question, assessment and chunk when the checkpoint fails after push', async () => {
  const {
    course,
    questions: [question],
    editor,
    job,
  } = await prepareDeletion(['retry']);
  const previous = await captureDatabaseSnapshot();
  const previousChunks = await dumpTableWithSchema('chunks', ChunkSchema);
  const load = vi.spyOn(courseDB, 'loadFullCourse');
  const checkpoint = vi
    .spyOn(courseModel, 'publishCourseSyncState')
    .mockRejectedValueOnce(new Error('Deletion checkpoint failed'));
  await expect(editor.executeWithServerJob(job)).rejects.toThrow('Deletion checkpoint failed');

  expect(load).not.toHaveBeenCalled();
  assertSnapshotsMatch(previous, await captureDatabaseSnapshot());
  assert.deepEqual(await dumpTableWithSchema('chunks', ChunkSchema), previousChunks);
  assert.equal((await selectCourseById(course.id)).commit_hash, course.commit_hash);
  const remoteHash = await getCourseCommitHash(fixture.courseOriginDir);
  assert.notEqual(remoteHash, course.commit_hash);

  checkpoint.mockRestore();
  await syncRemote();
  assert.isNotNull((await selectQuestionById(question.id)).deleted_at);
  assert.equal((await selectCourseById(course.id)).commit_hash, remoteHash);
});

it('does not delete a replacement question at the same QID after fetching', async () => {
  const { course, editor, job } = await prepareDeletion(['replacement']);
  const file = path.join(fixture.courseOriginDir, 'questions/replacement/info.json');
  const uuid = randomUUID();
  await fs.writeJson(file, { ...(await fs.readJson(file)), uuid });
  await execa('git', ['add', 'questions/replacement/info.json'], { cwd: fixture.courseOriginDir });
  await execa('git', ['commit', '-m', 'Replace the question at the same QID'], {
    cwd: fixture.courseOriginDir,
  });
  const replacementHash = await getCourseCommitHash(fixture.courseOriginDir);

  await expect(editor.executeWithServerJob(job)).rejects.toThrow('changed identity');
  assert.equal(await getCourseCommitHash(fixture.courseOriginDir), replacementHash);
  assert.isNull((await selectQuestionByUuid({ course_id: course.id, uuid })).deleted_at);
});

it('uses full sync when a remote assessment edit is pending along with the deletion', async () => {
  const { editor, job } = await prepareDeletion(['pending']);
  const relativeFile = path.join(assessmentsPath, 'pending/infoAssessment.json');
  const file = path.join(fixture.courseOriginDir, relativeFile);
  await fs.writeJson(file, { ...(await fs.readJson(file)), title: 'Remote title' });
  await execa('git', ['add', relativeFile], { cwd: fixture.courseOriginDir });
  await execa('git', ['commit', '-m', 'Edit the assessment before the deletion'], {
    cwd: fixture.courseOriginDir,
  });

  const load = vi.spyOn(courseDB, 'loadFullCourse');
  await editor.executeWithServerJob(job);
  expect(load).toHaveBeenCalledOnce();
  const assessment = await selectAssessmentByShortName({
    course_instance_id: '1',
    short_name: 'pending',
  });
  assert.equal(assessment.title, 'Remote title');
  assert.deepEqual((await fs.readJson(file)).zones[0].questions, [
    { id: 'test/question', points: 2 },
  ]);
});

it('uses full sync to remove a tag whose last question was deleted', async () => {
  const { editor, job } = await prepareDeletion(['catalog']);
  const tag = 'only-used-by-deleted-question';
  assert.include(
    (await captureDatabaseSnapshot()).tags.map(({ name }) => name),
    tag,
  );
  const load = vi.spyOn(courseDB, 'loadFullCourse');
  await editor.executeWithServerJob(job);

  expect(load).toHaveBeenCalledOnce();
  assert.notInclude(
    (await captureDatabaseSnapshot()).tags.map(({ name }) => name),
    tag,
  );
});
