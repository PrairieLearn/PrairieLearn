import { randomUUID } from 'node:crypto';
import path from 'node:path';

import { execa } from 'execa';
import fs from 'fs-extra';
import { afterAll, afterEach, aroundAll, assert, beforeAll, expect, it, vi } from 'vitest';

import * as chunks from '../lib/chunks.js';
import { pullAndUpdateCourse } from '../lib/course.js';
import { ChunkSchema } from '../lib/db-types.js';
import { QuestionAddEditor, QuestionCopyEditor } from '../lib/editors.js';
import { features } from '../lib/features/index.js';
import { selectAssessmentSetsForCourse } from '../models/assessment-set.js';
import { selectAssessmentByTid } from '../models/assessment.js';
import * as courseModel from '../models/course.js';
import { getCourseCommitHash, selectCourseById } from '../models/course.js';
import { selectQuestionByQid, selectQuestionByUuid } from '../models/question.js';
import { selectUserById } from '../models/user.js';
import * as courseDB from '../sync/course-db.js';

import { type CourseRepoFixture, createCourseRepoFixture } from './helperCourse.js';
import { selectQuestionVersions } from './helperQuestionVersions.js';
import * as helperServer from './helperServer.js';
import {
  assertSnapshotsMatch,
  captureDatabaseSnapshot,
  dumpTableWithSchema,
  syncCourseData,
} from './sync/util.js';
import { withConfig } from './utils/config.js';

let fixture: CourseRepoFixture;

async function sync() {
  const course = await selectCourseById('1');
  const user = await selectUserById('1');
  const { jobPromise } = await pullAndUpdateCourse({
    course,
    userId: user.id,
    authnUserId: user.id,
  });
  await jobPromise;
}

aroundAll((runSuite) => withConfig({ fileEditorUseGit: true, chunksGenerator: true }, runSuite));
beforeAll(async () => {
  fixture = await createCourseRepoFixture({
    populateOrigin: async (origin) => {
      await fs.copy(path.join(import.meta.dirname, 'testFileEditor/courseTemplate'), origin);
      const courseFile = path.join(origin, 'infoCourse.json');
      await fs.writeJson(courseFile, {
        ...(await fs.readJson(courseFile)),
        assessmentSets: [{ name: 'Custom', abbreviation: 'C', heading: 'Custom', color: 'blue1' }],
      });
      const assessments = path.join(origin, 'courseInstances/Fa18/assessments');
      await fs.outputJson(path.join(assessments, 'Catalog/infoAssessment.json'), {
        ...(await fs.readJson(path.join(assessments, 'HW1/infoAssessment.json'))),
        uuid: randomUUID(),
        set: 'Quiz',
        number: '3',
      });
    },
  });
  await helperServer.before(fixture.courseLiveDir)();
  await features.enable('partial-course-sync');
  await sync();
});

afterEach(() => vi.restoreAllMocks());

afterAll(async () => {
  try {
    await helperServer.after();
  } finally {
    await fs.remove(fixture.baseDir);
  }
});

it('uses full sync when recovering the last error removes a built-in assessment set', async () => {
  const relativeFile = 'courseInstances/Fa18/assessments/Catalog/infoAssessment.json';
  const file = path.join(fixture.courseOriginDir, relativeFile);
  await fs.writeJson(file, {
    ...(await fs.readJson(file)),
    set: 'Custom',
    zones: [{ questions: [{ id: 'missing-catalog-qid', points: 1 }] }],
  });
  await execa('git', ['add', relativeFile], { cwd: fixture.courseOriginDir });
  await execa('git', ['commit', '-m', 'Change the set and reference a missing question'], {
    cwd: fixture.courseOriginDir,
  });
  await sync();
  const target = () => selectAssessmentByTid({ course_instance_id: '1', tid: 'Catalog' });
  assert.include((await target()).sync_errors!, 'missing-catalog-qid');
  assert.include(
    (await selectAssessmentSetsForCourse('1')).map(({ name }) => name),
    'Quiz',
  );

  const user = await selectUserById('1');
  const course = await selectCourseById('1');
  const editor = new QuestionAddEditor({
    locals: { course, user, authz_data: { has_course_permission_edit: true, authn_user: user } },
    qid: 'missing-catalog-qid',
    title: 'Recovered question',
  });
  const load = vi.spyOn(courseDB, 'loadFullCourse');
  await editor.executeWithServerJob(await editor.prepareServerJob());

  expect(load).toHaveBeenCalledOnce();
  assert.isNull((await target()).sync_errors);
  assert.notInclude(
    (await selectAssessmentSetsForCourse('1')).map(({ name }) => name),
    'Quiz',
  );
});

it.each(['create', 'copy'] as const)(
  'recovers the affected assessment when using %s for a missing question',
  async (mode) => {
    const sourceQid = 'test/question';
    const qid = mode === 'copy' ? 'test/question_copy1' : 'recovered-question';
    const originPath = path.join(
      fixture.courseOriginDir,
      'courseInstances/Fa18/assessments/HW1/infoAssessment.json',
    );
    const assessment = await fs.readJson(originPath);
    await fs.writeJson(originPath, {
      ...assessment,
      zones: [{ questions: [{ id: qid, points: 10 }] }],
    });
    const unrelatedPath = path.join(
      fixture.courseOriginDir,
      'courseInstances/Fa18/assessments/HW2/infoAssessment.json',
    );
    const unrelatedUuid = (await fs.pathExists(unrelatedPath))
      ? (await fs.readJson(unrelatedPath)).uuid
      : randomUUID();
    await fs.outputJson(unrelatedPath, {
      ...assessment,
      uuid: unrelatedUuid,
      number: '2',
      zones: [{ questions: [{ id: 'still-missing', points: 10 }] }],
    });
    await execa('git', ['add', '.'], { cwd: fixture.courseOriginDir });
    await execa('git', ['commit', '-m', 'Missing question references'], {
      cwd: fixture.courseOriginDir,
    });
    await execa('git', ['pull'], { cwd: fixture.courseLiveDir });
    await syncCourseData(fixture.courseLiveDir);
    await sync();
    const before = await captureDatabaseSnapshot();
    assert.include(
      before.assessments.find((assessment) => assessment.short_name === 'HW1')!.sync_errors!,
      qid,
    );
    const user = await selectUserById('1');
    const course = await selectCourseById('1');
    const load = vi.spyOn(courseDB, 'loadFullCourse');
    const locals = {
      course,
      user,
      authz_data: { has_course_permission_edit: true, authn_user: user },
    };
    const editor =
      mode === 'create'
        ? new QuestionAddEditor({ locals, qid, title: 'Recovered question' })
        : new QuestionCopyEditor({
            locals,
            from_course: course,
            from_qid: sourceQid,
            from_path: path.join(course.path, 'questions', sourceQid),
            is_transfer: false,
          });
    if (mode === 'create') {
      const beforeChunks = await dumpTableWithSchema('chunks', ChunkSchema);
      const fail = vi
        .spyOn(courseModel, 'publishCourseSyncState')
        .mockRejectedValueOnce(new Error('Recovery checkpoint failed'));
      // oxlint-disable-next-line vitest/no-conditional-expect -- Exercise rollback once in the creation case.
      await expect(editor.executeWithServerJob(await editor.prepareServerJob())).rejects.toThrow(
        'Recovery checkpoint failed',
      );
      fail.mockRestore();
      assert.deepEqual(await captureDatabaseSnapshot(), before);
      assert.deepEqual(await dumpTableWithSchema('chunks', ChunkSchema), beforeChunks);
      assert.equal((await selectCourseById(course.id)).commit_hash, course.commit_hash);
      assert.notEqual(await getCourseCommitHash(fixture.courseOriginDir), course.commit_hash);
      const retry = new QuestionAddEditor({
        locals,
        qid: 'after-recovery-failure',
        title: 'After recovery failure',
      });
      await retry.executeWithServerJob(await retry.prepareServerJob());
    } else {
      await editor.executeWithServerJob(await editor.prepareServerJob());
    }
    expect(load).not.toHaveBeenCalled();
    const question = await selectQuestionByUuid({ course_id: course.id, uuid: editor.uuid });
    assert.equal(question.qid, qid);
    assert.notEqual(
      question.id,
      (await selectQuestionByQid({ course_id: course.id, qid: sourceQid })).id,
    );
    const after = await captureDatabaseSnapshot();
    const repaired = after.assessments.find((assessment) => assessment.short_name === 'HW1')!;
    assert.isNull(repaired.sync_errors);
    assert.equal(repaired.title, assessment.title);
    assert.isTrue(
      after.assessmentQuestions.some(
        (aq) =>
          aq.assessment_id === repaired.id &&
          aq.question_id === question.id &&
          aq.deleted_at === null,
      ),
    );
    assert.deepEqual(
      after.assessments.find((assessment) => assessment.short_name === 'HW2'),
      before.assessments.find((assessment) => assessment.short_name === 'HW2'),
    );
    load.mockRestore();
    await syncCourseData(fixture.courseLiveDir);
    assertSnapshotsMatch(after, await captureDatabaseSnapshot());
    await sync();
  },
);

it('creates and copies questions without loading the course and matches full sync', async () => {
  const course = await selectCourseById('1');
  const user = await selectUserById('1');
  const locals = {
    course: await selectCourseById(course.id),
    user,
    authz_data: { has_course_permission_edit: true, authn_user: user },
  };
  const sourceQid = 'test/question';
  const editors = [
    new QuestionAddEditor({ locals, qid: 'new-question', title: 'New question' }),
    new QuestionCopyEditor({
      locals,
      from_course: course,
      from_qid: sourceQid,
      from_path: path.join(course.path, 'questions', sourceQid),
      is_transfer: false,
    }),
  ];
  const load = vi.spyOn(courseDB, 'loadFullCourse');
  try {
    for (const editor of editors) {
      await editor.executeWithServerJob(await editor.prepareServerJob());
      assert.equal(load.mock.calls.length, 0);
      const question = await selectQuestionByUuid({ course_id: course.id, uuid: editor.uuid });
      const versions = await selectQuestionVersions(question.id);
      expect(versions).toMatchObject([
        {
          settings: { title: question.title, directory: question.qid },
          superseded_at: null,
        },
      ]);
      const targeted = await captureDatabaseSnapshot();
      await syncCourseData(course.path);
      await sync();
      const full = await captureDatabaseSnapshot();
      assertSnapshotsMatch(targeted, full);
      assert.deepEqual(await selectQuestionVersions(question.id), versions);
      load.mockClear();
    }
  } finally {
    load.mockRestore();
  }
});

it.each(['upload', 'database'] as const)(
  'recovers a pushed creation or copy and accumulated changes after a %s failure',
  async (failure) => {
    const course = await selectCourseById('1');
    const user = await selectUserById('1');
    const locals = {
      course,
      user,
      authz_data: { has_course_permission_edit: true, authn_user: user },
    };
    const editor =
      failure === 'upload'
        ? new QuestionAddEditor({ locals, qid: 'recovery-upload', title: 'Recovery upload' })
        : new QuestionCopyEditor({
            locals,
            from_course: course,
            from_qid: 'test/question',
            from_path: path.join(course.path, 'questions/test/question'),
            is_transfer: false,
          });
    const before = await captureDatabaseSnapshot();
    const beforeChunks = await dumpTableWithSchema('chunks', ChunkSchema);
    const load = vi.spyOn(courseDB, 'loadFullCourse');
    const fault =
      failure === 'upload'
        ? vi
            .spyOn(chunks, 'prepareQuestionContentChunks')
            .mockRejectedValueOnce(new Error('Upload failed'))
        : vi
            .spyOn(courseModel, 'publishCourseSyncState')
            .mockRejectedValueOnce(new Error('Checkpoint failed'));
    await expect(editor.executeWithServerJob(await editor.prepareServerJob())).rejects.toThrow(
      failure === 'upload' ? 'Upload failed' : 'Checkpoint failed',
    );
    fault.mockRestore();
    assert.deepEqual(await captureDatabaseSnapshot(), before);
    assert.deepEqual(await dumpTableWithSchema('chunks', ChunkSchema), beforeChunks);
    assert.equal((await selectCourseById(course.id)).commit_hash, course.commit_hash);
    assert.notEqual(await getCourseCommitHash(course.path), course.commit_hash);
    if (failure === 'upload') {
      const remotePath = path.join(
        fixture.courseOriginDir,
        'questions/test/question/question.html',
      );
      await fs.writeFile(remotePath, `<p>Accumulated ${failure}</p>`);
      await execa('git', ['add', '.'], { cwd: fixture.courseOriginDir });
      await execa('git', ['commit', '-m', 'Accumulated content'], { cwd: fixture.courseOriginDir });
      const { jobPromise } = await pullAndUpdateCourse({
        course: await selectCourseById(course.id),
        userId: user.id,
        authnUserId: user.id,
      });
      await jobPromise;
    } else {
      const next = new QuestionAddEditor({
        locals: { ...locals, course: await selectCourseById(course.id) },
        qid: 'after-failed-copy',
        title: 'After failed copy',
      });
      await next.executeWithServerJob(await next.prepareServerJob());
    }
    expect(load).toHaveBeenCalledTimes(failure === 'upload' ? 1 : 0);
    const created = await selectQuestionByUuid({ course_id: course.id, uuid: editor.uuid });
    assert.equal(
      (await selectCourseById(course.id)).commit_hash,
      await getCourseCommitHash(course.path),
    );
    const activeChunks = await chunks.selectChunksForCourse(course.id);
    assert.lengthOf(
      activeChunks.filter((chunk) => chunk.question_id === created.id),
      1,
    );
    const source = await selectQuestionByQid({ course_id: course.id, qid: 'test/question' });
    assert.lengthOf(
      activeChunks.filter((chunk) => chunk.question_id === source.id),
      1,
    );
    const targeted = await captureDatabaseSnapshot();
    await syncCourseData(course.path);
    await sync();
    assertSnapshotsMatch(targeted, await captureDatabaseSnapshot());
  },
);

it('resolves copies of a new origin regardless of insertion order and matches full sync', async () => {
  const course = await selectCourseById('1');
  const originalPath = path.join(fixture.courseOriginDir, 'questions/test/question/info.json');
  const original = await fs.readJson(originalPath);
  const sourceUuid = randomUUID();
  const copyUuid = randomUUID();
  await fs.writeJson(originalPath, {
    ...original,
    copiedFrom: `${course.uuid.toUpperCase()}/${sourceUuid.toUpperCase()}/zz-source`,
  });
  await execa('git', ['add', '.'], { cwd: fixture.courseOriginDir });
  await execa('git', ['commit', '-m', 'Existing copy with a pending origin'], {
    cwd: fixture.courseOriginDir,
  });
  await execa('git', ['pull'], { cwd: fixture.courseLiveDir });
  await syncCourseData(course.path);
  await sync();
  assert.isNull(
    (await selectQuestionByQid({ course_id: course.id, qid: 'test/question' }))
      .copied_from_question_id,
  );
  await fs.outputJson(path.join(fixture.courseOriginDir, 'questions/zz-source/info.json'), {
    ...original,
    uuid: sourceUuid,
    title: 'New origin',
  });
  await fs.outputJson(path.join(fixture.courseOriginDir, 'questions/aa-copy/info.json'), {
    ...original,
    uuid: copyUuid,
    title: 'New copy',
    copiedFrom: `${course.uuid}/${sourceUuid}`,
  });
  await execa('git', ['add', '.'], { cwd: fixture.courseOriginDir });
  await execa('git', ['commit', '-m', 'New origin and dependent copy'], {
    cwd: fixture.courseOriginDir,
  });
  const user = await selectUserById('1');
  const load = vi.spyOn(courseDB, 'loadFullCourse');
  await execa('git', ['pull', '--ff-only'], { cwd: fixture.courseLiveDir });
  const editor = new QuestionAddEditor({
    locals: {
      course: await selectCourseById(course.id),
      user,
      authz_data: { has_course_permission_edit: true, authn_user: user },
    },
    qid: 'another-origin',
    title: 'Another origin',
  });
  await editor.executeWithServerJob(await editor.prepareServerJob());
  expect(load).not.toHaveBeenCalled();
  const source = await selectQuestionByUuid({ course_id: course.id, uuid: sourceUuid });
  assert.equal(
    (await selectQuestionByUuid({ course_id: course.id, uuid: copyUuid })).copied_from_question_id,
    source.id,
  );
  assert.equal(
    (await selectQuestionByQid({ course_id: course.id, qid: 'test/question' }))
      .copied_from_question_id,
    source.id,
  );
  const targeted = await captureDatabaseSnapshot();
  await syncCourseData(course.path);
  await sync();
  assertSnapshotsMatch(targeted, await captureDatabaseSnapshot());
});

it('uses full sync when an added question repeats an unresolved UUID', async () => {
  const source = path.join(fixture.courseOriginDir, 'questions/test/question');
  const duplicate = path.join(fixture.courseOriginDir, 'questions/duplicate');
  await fs.copy(source, duplicate);
  await execa('git', ['add', '.'], { cwd: fixture.courseOriginDir });
  await execa('git', ['commit', '-m', 'Unresolved UUID fixture'], { cwd: fixture.courseOriginDir });
  await execa('git', ['pull'], { cwd: fixture.courseLiveDir });
  await syncCourseData(fixture.courseLiveDir);
  await sync();
  assert.isNull((await selectQuestionByQid({ course_id: '1', qid: 'test/question' })).uuid);
  await fs.copy(source, path.join(fixture.courseOriginDir, 'questions/third-duplicate'));
  await execa('git', ['add', '.'], { cwd: fixture.courseOriginDir });
  await execa('git', ['commit', '-m', 'Another unresolved UUID'], { cwd: fixture.courseOriginDir });
  const user = await selectUserById('1');
  const load = vi.spyOn(courseDB, 'loadFullCourse');
  const { jobPromise } = await pullAndUpdateCourse({
    course: await selectCourseById('1'),
    userId: user.id,
    authnUserId: user.id,
  });
  await jobPromise;
  expect(load).toHaveBeenCalled();
  const question = await selectQuestionByQid({ course_id: '1', qid: 'third-duplicate' });
  assert.isNull(question.uuid);
  assert.include(
    (await selectQuestionByQid({ course_id: '1', qid: 'test/question' })).sync_warnings!,
    'third-duplicate',
  );
});

it('keeps the remaining missing QID in the diagnostics when recovery is incomplete', async () => {
  const relativeFile = 'courseInstances/Fa18/assessments/HW2/infoAssessment.json';
  const file = path.join(fixture.courseOriginDir, relativeFile);
  const original = await fs.readJson(file);
  await fs.writeJson(file, {
    ...original,
    zones: [
      {
        questions: [
          {
            alternatives: [
              { id: 'partly-recovered', points: 10 },
              { id: 'unresolved-question', points: 10 },
            ],
          },
        ],
      },
    ],
  });
  await execa('git', ['add', relativeFile], { cwd: fixture.courseOriginDir });
  await execa('git', ['commit', '-m', 'Add two missing references'], {
    cwd: fixture.courseOriginDir,
  });
  await sync();
  const course = await selectCourseById('1');
  const user = await selectUserById('1');
  const editor = new QuestionAddEditor({
    locals: { course, user, authz_data: { has_course_permission_edit: true, authn_user: user } },
    qid: 'partly-recovered',
    title: 'Partly recovered',
  });
  const load = vi.spyOn(courseDB, 'loadFullCourse');
  await expect(editor.executeWithServerJob(await editor.prepareServerJob())).rejects.toThrow(
    'One or more JSON files',
  );
  expect(load).toHaveBeenCalledOnce();
  const { assessments } = await captureDatabaseSnapshot();
  const remaining = assessments.find(({ short_name }) => short_name === 'HW2')!;
  assert.include(remaining.sync_errors!, 'unresolved-question');
  assert.notInclude(remaining.sync_errors!, 'partly-recovered');
});
