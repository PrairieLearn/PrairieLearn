import { randomUUID } from 'node:crypto';
import path from 'node:path';

import { execa } from 'execa';
import fs from 'fs-extra';
import { afterAll, afterEach, aroundAll, assert, beforeAll, expect, it, vi } from 'vitest';

import * as chunks from '../lib/chunks.js';
import { pullAndUpdateCourse } from '../lib/course.js';
import { ChunkSchema } from '../lib/db-types.js';
import { QuestionDeleteEditor } from '../lib/editors.js';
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
    {
      fileEditorUseGit: true,
      chunksGenerator: true,
      checkSharingOnSync: true,
      features: { 'question-sharing': true, 'partial-course-sync': true },
    },
    runSuite,
  ),
);
beforeAll(async () => {
  fixture = await createCourseRepoFixture({
    populateOrigin: async (origin) => {
      await fs.copy(path.join(import.meta.dirname, 'testFileEditor/courseTemplate'), origin);
      const question = await fs.readJson(path.join(origin, 'questions/test/question/info.json'));
      for (const qid of [
        'unlinked',
        'batch-a',
        'batch-b',
        'retry',
        'replacement',
        'pending',
        'mixed-private',
        'mixed-public',
        'flag-off',
        'missing-uuid',
        'invalid-json',
      ]) {
        await fs.outputJson(path.join(origin, 'questions', qid, 'info.json'), {
          ...question,
          uuid: randomUUID(),
          sharePublicly: qid === 'mixed-public',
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

it.each([
  { scenario: 'one question is shared', qids: ['mixed-private', 'mixed-public'], partial: true },
  { scenario: 'partial sync is disabled', qids: ['flag-off'], partial: false },
])('checks sharing before pushing a deletion when $scenario', async ({ qids, partial }) => {
  await withConfig(
    { features: { 'question-sharing': true, 'partial-course-sync': partial } },
    async () => {
      const { questions, editor, job } = await prepareDeletion(qids);
      const previousHash = await getCourseCommitHash(fixture.courseOriginDir);
      const loadFullCourse = courseDB.loadFullCourse;
      const load = vi.spyOn(courseDB, 'loadFullCourse').mockImplementationOnce(async (...args) => {
        assert.equal(await getCourseCommitHash(fixture.courseOriginDir), previousHash);
        return await loadFullCourse(...args);
      });
      await editor.executeWithServerJob(job);
      expect(load).toHaveBeenCalled();
      for (const question of questions) {
        assert.isNotNull((await selectQuestionById(question.id)).deleted_at);
      }
    },
  );
});

async function commitQuestionDirectory(qid: string, message: string) {
  const gitOptions = { cwd: fixture.courseOriginDir };
  await execa('git', ['add', '--', `questions/${qid}`], gitOptions);
  await execa('git', ['commit', '-m', message], gitOptions);
}

it('deletes a diagnostic directory whose question metadata is still missing', async () => {
  const qid = 'still-missing';
  const dir = path.join(fixture.courseOriginDir, 'questions', qid);
  await fs.outputFile(path.join(dir, 'question.html'), 'Incomplete question');
  await commitQuestionDirectory(qid, 'Add incomplete question');
  await syncRemote();
  const {
    questions: [question],
    editor,
    job,
  } = await prepareDeletion([qid]);
  assert.isNull(question.uuid);

  await editor.executeWithServerJob(job);
  assert.isFalse(await fs.pathExists(dir));
  assert.isNotNull((await selectQuestionById(question.id)).deleted_at);
});

it.each([
  { original: 'question', replacement: 'children' },
  { original: 'diagnostic', replacement: 'children' },
  { original: 'diagnostic', replacement: 'question' },
])(
  'preserves the selected batch when a $original is replaced by $replacement',
  async ({ original, replacement }) => {
    const qid = `${original}-to-${replacement}`;
    const dir = path.join(fixture.courseOriginDir, 'questions', qid);
    const template = await fs.readJson(
      path.join(fixture.courseOriginDir, 'questions/test/question/info.json'),
    );
    await fs.outputFile(path.join(dir, 'question.html'), 'Original content');
    if (original === 'question') {
      await fs.writeJson(path.join(dir, 'info.json'), { ...template, uuid: randomUUID() });
    }
    await commitQuestionDirectory(qid, 'Add original question directory');
    await syncRemote();
    const { editor, job } = await prepareDeletion(['test/question', qid]);

    await fs.remove(dir);
    const newQids = replacement === 'children' ? [`${qid}/one`, `${qid}/two`] : [qid];
    for (const newQid of newQids) {
      await fs.outputJson(path.join(fixture.courseOriginDir, 'questions', newQid, 'info.json'), {
        ...template,
        uuid: randomUUID(),
      });
    }
    await commitQuestionDirectory(qid, 'Replace question directory on the remote');
    const replacementHash = await getCourseCommitHash(fixture.courseOriginDir);

    await expect(editor.executeWithServerJob(job)).rejects.toThrow(
      `Question "${qid}" changed identity`,
    );
    assert.equal(await getCourseCommitHash(fixture.courseOriginDir), replacementHash);
    for (const preservedQid of ['test/question', ...newQids]) {
      assert.isTrue(
        await fs.pathExists(
          path.join(fixture.courseOriginDir, 'questions', preservedQid, 'info.json'),
        ),
      );
    }
  },
);

it.each([
  { qid: 'missing-uuid', batch: false },
  { qid: 'invalid-json', batch: true },
])('rejects deletion after fetching a question with $qid', async ({ qid, batch }) => {
  const qids = batch ? ['test/question', qid] : [qid];
  const { editor, job } = await prepareDeletion(qids);
  const relativeFile = path.join('questions', qid, 'info.json');
  const file = path.join(fixture.courseOriginDir, relativeFile);
  if (qid === 'missing-uuid') {
    const info = await fs.readJson(file);
    delete info.uuid;
    await fs.writeJson(file, info);
  } else {
    await fs.writeFile(file, '{');
  }
  await execa('git', ['add', relativeFile], { cwd: fixture.courseOriginDir });
  await execa('git', ['commit', '-m', 'Make the question identity unreadable'], {
    cwd: fixture.courseOriginDir,
  });
  const remoteHash = await getCourseCommitHash(fixture.courseOriginDir);

  await expect(editor.executeWithServerJob(job)).rejects.toThrow(
    `Question "${qid}" changed identity. Use Pull from remote, then review your selection before deleting.`,
  );
  assert.equal(await getCourseCommitHash(fixture.courseOriginDir), remoteHash);
  for (const selected of qids) {
    assert.isTrue(await fs.pathExists(path.join(fixture.courseOriginDir, 'questions', selected)));
  }
});

it('uses full sync only when a batch leaves a grouping directory with a new missing-info error', async () => {
  const questionsDir = path.join(fixture.courseOriginDir, 'questions');
  const group = 'nested/unit';
  const sibling = 'nested/other';
  const template = await fs.readJson(path.join(questionsDir, 'test/question/info.json'));
  for (const qid of [
    `${group}/first/one`,
    `${group}/second/two`,
    `${group}/second/three`,
    `${sibling}/valid`,
  ]) {
    await fs.outputJson(path.join(questionsDir, qid, 'info.json'), {
      ...template,
      uuid: randomUUID(),
    });
  }
  await fs.outputFile(path.join(questionsDir, group, 'README.md'), 'Unit notes');
  await fs.outputFile(path.join(questionsDir, sibling, 'incomplete/question.html'), 'Incomplete');
  await commitQuestionDirectory(
    'nested',
    'Add nested questions and a sibling with missing metadata',
  );
  await syncRemote();

  const selectQuestion = (qid: string) => selectQuestionByQid({ course_id: '1', qid });
  const incomplete = await selectQuestion(`${sibling}/incomplete`);
  assert.include(
    incomplete.sync_errors!,
    `Missing JSON file: questions/${sibling}/incomplete/info.json`,
  );
  const first = await prepareDeletion([`${group}/first/one`, `${sibling}/valid`]);
  const loadFullCourse = courseDB.loadFullCourse;
  const load = vi.spyOn(courseDB, 'loadFullCourse');
  await first.editor.executeWithServerJob(first.job);
  expect(load).not.toHaveBeenCalled();
  assert.isFalse(await fs.pathExists(path.join(questionsDir, group, 'first')));
  assert.equal((await selectQuestion(`${sibling}/incomplete`)).sync_errors, incomplete.sync_errors);

  const batch = await prepareDeletion([`${group}/second/two`, `${group}/second/three`]);
  const previousHash = await getCourseCommitHash(fixture.courseOriginDir);
  load.mockImplementationOnce(async (...args) => {
    assert.notEqual(await getCourseCommitHash(fixture.courseOriginDir), previousHash);
    return await loadFullCourse(...args);
  });
  await expect(batch.editor.executeWithServerJob(batch.job)).rejects.toThrow(
    'JSON files contained errors',
  );
  expect(load).toHaveBeenCalledOnce();
  assert.deepEqual(await fs.readdir(path.join(questionsDir, group)), ['README.md']);
  const errorAfterSave = (await selectQuestion(group)).sync_errors;
  assert.include(errorAfterSave!, `Missing JSON file: questions/${group}/info.json`);
  const remoteHash = await getCourseCommitHash(fixture.courseOriginDir);
  assert.equal((await selectCourseById(batch.course.id)).commit_hash, remoteHash);

  await syncRemote();
  assert.equal((await selectQuestion(group)).sync_errors, errorAfterSave);
  assert.equal((await selectCourseById(batch.course.id)).commit_hash, remoteHash);
});
