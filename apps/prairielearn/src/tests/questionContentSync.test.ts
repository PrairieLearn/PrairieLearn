import { randomUUID } from 'node:crypto';
import path from 'node:path';

import { format } from 'date-fns';
import { execa } from 'execa';
import fs from 'fs-extra';
import {
  afterAll,
  afterEach,
  aroundEach,
  assert,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

import { FileAccessError } from '@prairielearn/path-utils';
import { execute, loadSqlEquiv } from '@prairielearn/postgres';

import { b64EncodeUnicode } from '../lib/base64-util.js';
import * as chunks from '../lib/chunks.js';
import { config } from '../lib/config.js';
import { getCourseFilesClient } from '../lib/course-files-api.js';
import { pullAndUpdateCourse } from '../lib/course.js';
import {
  AssessmentQuestionSchema,
  AssessmentSchema,
  ChunkSchema,
  QuestionSchema,
  QuestionTagSchema,
  TagSchema,
  TopicSchema,
  type User,
} from '../lib/db-types.js';
import { getOriginalHash } from '../lib/editorUtil.js';
import {
  FileModifyEditor,
  MultiEditor,
  QuestionAddEditor,
  QuestionDeleteEditor,
  QuestionModifyEditor,
  QuestionRenameEditor,
  classifyEditOutcome,
} from '../lib/editors.js';
import { features } from '../lib/features/index.js';
import { selectJobsByJobSequenceId } from '../lib/server-jobs.js';
import { selectAssessmentQuestionByQuestionId } from '../models/assessment-question.js';
import { selectAssessmentById } from '../models/assessment.js';
import * as courseModel from '../models/course.js';
import { getCourseCommitHash, selectCourseById, updateCourseColumn } from '../models/course.js';
import * as questionModel from '../models/question.js';
import { selectOptionalQuestionByQid, selectQuestionByQid } from '../models/question.js';
import { selectSharingSetsForQuestion } from '../models/sharing-set.js';
import { selectTagsByQuestionId } from '../models/tags.js';
import { selectTopicsByCourseId } from '../models/topics.js';
import { selectOrInsertUserByUid } from '../models/user.js';
import { type ZoneAssessmentJsonInput } from '../schemas/infoAssessment.js';
import * as courseDB from '../sync/course-db.js';
import * as assessmentSync from '../sync/fromDisk/assessments.js';
import * as questionSync from '../sync/questionSync.js';

import {
  type CourseRepoFixture,
  commitOriginAndSync,
  createCourseRepoFixture,
} from './helperCourse.js';
import * as helperDb from './helperDb.js';
import { selectChunkCreationDate, selectQuestionVersions } from './helperQuestionVersions.js';
import * as util from './sync/util.js';
import { withConfig } from './utils/config.js';

const sql = loadSqlEquiv(import.meta.url);

describe('content-only question save', () => {
  const qid = 'nested/question';
  const originContents = '<p>Original</p>';
  let fixture: CourseRepoFixture;
  let courseId: string;
  let courseDir: string;
  let filePath: string;
  let user: User;

  aroundEach((runTest) =>
    withConfig({ fileEditorUseGit: true, chunksGenerator: true, chunksConsumer: false }, runTest),
  );
  beforeAll(helperDb.before);
  afterAll(helperDb.after);
  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.remove(fixture.baseDir);
  });
  beforeEach(async () => {
    await helperDb.resetDatabase();
    await features.enable('partial-course-sync');
    const data = util.getCourseData();
    data.questions[qid] = {
      ...data.questions[util.QUESTION_ID],
      uuid: randomUUID(),
      dependencies: {},
    };
    fixture = await createCourseRepoFixture({
      populateOrigin: async (directory) => {
        await util.writeCourseToDirectory(data, directory);
        await fs.writeFile(path.join(directory, 'questions', qid, 'question.html'), originContents);
        await fs.writeFile(
          path.join(directory, 'questions', util.QUESTION_ID, 'question.html'),
          originContents,
        );
      },
    });
    courseDir = fixture.courseLiveDir;
    const result = await util.syncCourseData(courseDir);
    courseId = result.courseId;
    filePath = path.join(courseDir, 'questions', qid, 'question.html');
    user = await selectOrInsertUserByUid('editor@example.com');
    await sync();
  });

  async function save(
    targetPath = filePath,
    content = '<p>Updated</p>',
    options: { mode: 'file' | 'settings' } | { mode: 'rename'; title: string } = { mode: 'file' },
  ) {
    const course = await selectCourseById(courseId);
    const locals = {
      course,
      user,
      authz_data: { has_course_permission_edit: true, authn_user: user },
    };
    async function createRenameEditor(title?: string) {
      const question = await selectQuestionByQid({ course_id: courseId, qid });
      return new QuestionRenameEditor({
        locals: { ...locals, question },
        qid_new: qid,
        title_new: title,
      });
    }

    let editor: FileModifyEditor | MultiEditor | QuestionRenameEditor;
    if (options.mode === 'rename') {
      editor = await createRenameEditor(options.title);
    } else {
      const fileEditor = new FileModifyEditor({
        locals,
        container: { rootPath: courseDir, invalidRootPaths: [] },
        filePath: targetPath,
        editContents: b64EncodeUnicode(content),
        origHash: (await getOriginalHash(targetPath))!,
      });
      editor =
        options.mode === 'settings'
          ? new MultiEditor({ locals, description: 'Update question settings' }, [
              fileEditor,
              await createRenameEditor(),
            ])
          : fileEditor;
    }
    const job = await editor.prepareServerJob();
    return {
      editor,
      run: (options?: Parameters<FileModifyEditor['executeWithServerJob']>[1]) =>
        editor.executeWithServerJob(job, options),
      result: async () => (await selectJobsByJobSequenceId(job.jobSequenceId))[0],
    };
  }

  async function sync() {
    const { jobPromise } = await pullAndUpdateCourse({
      course: await selectCourseById(courseId),
      userId: user.id,
      authnUserId: user.id,
    });
    return await jobPromise;
  }

  async function questionLocals(targetQid: string) {
    return {
      course: await selectCourseById(courseId),
      question: await selectQuestionByQid({ course_id: courseId, qid: targetQid }),
      user,
      authz_data: { has_course_permission_edit: true, authn_user: user },
    };
  }

  async function commitRemote(message: string) {
    const options = { cwd: fixture.courseOriginDir };
    await execa('git', ['add', '-A'], options);
    await execa('git', ['commit', '-m', message], options);
  }

  it('keeps the last safe checkout on an invalid pull or editor push retry', async () => {
    const before = await getCourseCommitHash(courseDir);
    await fs.symlink('../outside', path.join(fixture.courseOriginDir, 'alias'));
    await commitRemote('Add escaping link');

    await expect((await save()).run()).rejects.toThrow('Unsafe course symlink');
    await sync();
    assert.equal(await getCourseCommitHash(courseDir), before);
    assert.equal((await selectCourseById(courseId)).commit_hash, before);
    assert.equal(await fs.readFile(filePath, 'utf8'), originContents);
    await expect(fs.lstat(path.join(courseDir, 'alias'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('does not materialize a rejected initial clone and can pull a repaired revision', async () => {
    await fs.remove(courseDir);
    const alias = path.join(fixture.courseOriginDir, 'alias');
    await fs.symlink(path.join(fixture.baseDir, 'external'), alias);
    await commitRemote('Add absolute link');
    await sync();
    await expect(fs.lstat(path.join(courseDir, 'alias'))).rejects.toMatchObject({ code: 'ENOENT' });
    await fs.unlink(alias);
    await commitRemote('Remove absolute link');
    await sync();
    assert.equal(await fs.readFile(filePath, 'utf8'), originContents);
  });

  it('treats a dangling dependency directory like an absent one during full sync', async () => {
    const { question } = await questionLocals(qid);
    const versions = await selectQuestionVersions(question.id);
    await fs.symlink('missing', path.join(courseDir, 'clientFilesCourse'));
    await util.syncCourseData(courseDir);
    assert.deepEqual(await selectQuestionVersions(question.id), versions);
  });

  it('refuses to create a question over a symlink', async () => {
    const alias = path.join(courseDir, 'questions/alias');
    await fs.symlink(qid, alias);
    const locals = await questionLocals(qid);
    const add = new QuestionAddEditor({ locals, qid: 'alias', title: 'New question' });
    await expect(add.write()).rejects.toMatchObject({ code: 'EEXIST' });
    assert.equal(await fs.readlink(alias), qid);
  });

  it('refuses to create or delete local drafts under a directory linked outside the course', async () => {
    const drafts = path.join(courseDir, 'questions', '__drafts__');
    await fs.rename(path.join(courseDir, 'questions/nested'), drafts);
    await util.syncCourseData(courseDir);
    const locals = await questionLocals('__drafts__/question');
    const outside = path.join(fixture.baseDir, 'outside');
    await fs.rename(drafts, outside);
    await fs.symlink(outside, drafts);

    const add = new QuestionAddEditor({ locals, isDraft: true });
    await expect(add.write()).rejects.toBeInstanceOf(FileAccessError);
    const editor = new QuestionDeleteEditor({ locals, questions: locals.question });
    await withConfig({ fileEditorUseGit: false }, async () => {
      await expect(
        editor.executeWithServerJob(await editor.prepareServerJob()),
      ).rejects.toBeInstanceOf(FileAccessError);
    });
    assert.deepEqual(await fs.readdir(outside), ['question']);
    assert.equal(
      await fs.readFile(path.join(outside, 'question/question.html'), 'utf8'),
      originContents,
    );
  });

  it('refuses draft reads and writes through a link outside the course in an existing checkout', async () => {
    const target = path.join(fixture.baseDir, 'external.html');
    await fs.writeFile(target, originContents);
    await fs.remove(filePath);
    await fs.symlink(path.relative(path.dirname(filePath), target), filePath);
    const locals = await questionLocals(qid);
    await expect(
      getCourseFilesClient().getQuestionFiles.query({
        course_id: courseId,
        question_id: locals.question.id,
      }),
    ).rejects.toThrow('File is outside the allowed directory.');
    const editor = new QuestionModifyEditor({
      locals,
      files: { 'question.html': b64EncodeUnicode('<p>Edit</p>') },
    });
    await expect(editor.write()).rejects.toBeInstanceOf(FileAccessError);
    assert.equal(await fs.readFile(target, 'utf8'), originContents);
  });

  it('rejects a rename that would make an internal relative symlink escape the course', async () => {
    const remote = fixture.courseOriginDir;
    const link = path.join('questions', qid, 'shared');
    await fs.symlink('../../../infoCourse.json', path.join(remote, link));
    await commitRemote('Add internal link');
    await sync();
    const before = await getCourseCommitHash(courseDir);
    const rename = new QuestionRenameEditor({
      locals: await questionLocals(qid),
      qid_new: 'shallower',
    });
    await expect(rename.executeWithServerJob(await rename.prepareServerJob())).rejects.toThrow(
      'Unsafe course symlink',
    );
    assert.equal(await getCourseCommitHash(courseDir), before);
    assert.equal(await fs.readlink(path.join(courseDir, link)), '../../../infoCourse.json');
  });

  it('writes independent metadata without mutating external or shared targets when copying a template with a linked info.json', async () => {
    const outsideInfo = path.join(fixture.baseDir, 'outside-info.json');
    const outsideOriginal = JSON.stringify({ uuid: randomUUID(), title: 'Outside', type: 'v3' });
    await fs.writeFile(outsideInfo, outsideOriginal);
    const inCourseTarget = path.join(fixture.courseOriginDir, 'outside-info.json');
    const inCourseOriginal = JSON.stringify({ uuid: randomUUID(), title: 'In-course', type: 'v3' });
    await fs.writeFile(inCourseTarget, inCourseOriginal);
    const templateDir = path.join(fixture.courseOriginDir, 'questions', 'nested', 'tpl');
    await fs.ensureDir(templateDir);
    await fs.writeFile(path.join(templateDir, 'question.html'), '<p>Template</p>');
    await fs.symlink('../../../outside-info.json', path.join(templateDir, 'info.json'));
    await commitRemote('Add nested template with linked info.json');
    await sync();

    const add = new QuestionAddEditor({
      locals: await questionLocals(qid),
      qid: 'shallow_copy',
      title: 'Independent copy',
      template_source: 'course',
      template_qid: 'nested/tpl',
    });
    await add.write();
    const copiedInfo = path.join(courseDir, 'questions', 'shallow_copy', 'info.json');
    assert.isFalse((await fs.lstat(copiedInfo)).isSymbolicLink());
    assert.equal((await fs.readJson(copiedInfo)).title, 'Independent copy');
    assert.equal(await fs.readFile(outsideInfo, 'utf8'), outsideOriginal);
    assert.equal(
      await fs.readFile(path.join(courseDir, 'outside-info.json'), 'utf8'),
      inCourseOriginal,
    );
  });

  it('uses full sync by default for saves and pulls and allows partial sync only while enabled', async () => {
    await withConfig(
      { checkSharingOnSync: true, features: { 'question-sharing': true } },
      async () => {
        await features.delete('partial-course-sync');
        await sync();
        const previousRemote = await getCourseCommitHash(fixture.courseOriginDir);
        const loadFullCourse = courseDB.loadFullCourse;
        const load = vi
          .spyOn(courseDB, 'loadFullCourse')
          .mockImplementationOnce(async (...args) => {
            assert.equal(await getCourseCommitHash(fixture.courseOriginDir), previousRemote);
            return await loadFullCourse(...args);
          });
        const partial = vi.spyOn(chunks, 'prepareQuestionContentChunks');
        await (await save()).run();
        expect(load).toHaveBeenCalledOnce();
        expect(partial).not.toHaveBeenCalled();
        load.mockClear();
        await sync();
        expect(load).toHaveBeenCalledOnce();

        const course = await selectCourseById(courseId);
        const context = { course_id: courseId, institution_id: course.institution_id };
        assert.isNull(course.sync_state);
        await features.enable('partial-course-sync', context);
        await sync();
        load.mockClear();
        await (await save(filePath, '<p>Enabled</p>')).run();
        expect(load).not.toHaveBeenCalled();
        expect(partial).toHaveBeenCalledOnce();

        await features.disable('partial-course-sync', context);
        partial.mockClear();
        await (await save(filePath, '<p>Disabled again</p>')).run();
        expect(load).toHaveBeenCalledOnce();
        expect(partial).not.toHaveBeenCalled();
        assert.isNull((await selectCourseById(courseId)).sync_state);
        assert.equal(await fs.readFile(filePath, 'utf8'), '<p>Disabled again</p>');
        assert.equal(
          (await selectCourseById(courseId)).commit_hash,
          await getCourseCommitHash(courseDir),
        );
      },
    );
  });

  it('seeds a missing fingerprint and reprocesses older versions without rebuilding existing chunks', async () => {
    const before = await selectCourseById(courseId);
    const state = before.sync_state!;
    assert.isNotNull(state.fingerprint);
    const beforeChunks = await chunks.selectChunksForCourse(courseId);
    const saveUnchangedFile = async () => await (await save(filePath, originContents)).run();

    await courseModel.publishCourseSyncState(courseId, before.commit_hash, null);
    const load = vi.spyOn(courseDB, 'loadFullCourse');
    await saveUnchangedFile();
    expect(load).toHaveBeenCalledOnce();
    assert.deepEqual((await selectCourseById(courseId)).sync_state, state);
    assert.deepEqual(await chunks.selectChunksForCourse(courseId), beforeChunks);

    await courseModel.publishCourseSyncState(courseId, before.commit_hash, {
      ...state.fingerprint,
      version: state.fingerprint.version - 1,
    });
    load.mockClear();
    await saveUnchangedFile();
    expect(load).toHaveBeenCalledOnce();
    const refreshed = await selectCourseById(courseId);
    assert.equal(refreshed.commit_hash, before.commit_hash);
    assert.deepEqual(refreshed.sync_state, state);

    await util.syncCourseData(courseDir);
    assert.deepEqual((await selectCourseById(courseId)).sync_state, {
      ...state,
      incomplete: true,
    });
  });

  it('revalidates sharing on feature changes and keeps recorded JSON errors without repeatedly doing full sync', async () => {
    const infoPath = path.join(fixture.courseOriginDir, 'questions', qid, 'info.json');
    const info = await fs.readJson(infoPath);
    await fs.writeJson(infoPath, { ...info, sharePublicly: true });
    await commitOriginAndSync(fixture, 'Make question public');
    await withConfig(
      {
        checkSharingOnSync: true,
        features: { 'question-sharing': true, 'consume-public-questions': false },
      },
      async () => {
        await sync();
        assert.isNull((await selectQuestionByQid({ course_id: courseId, qid })).sync_errors);
        const load = vi.spyOn(courseDB, 'loadFullCourse');
        await withConfig({ features: { 'question-sharing': false } }, async () => {
          await sync();
          expect(load).toHaveBeenCalledOnce();
          const question = await selectQuestionByQid({ course_id: courseId, qid });
          assert.include(question.sync_errors!, 'sharing is not enabled');
          const processed = await selectCourseById(courseId);
          assert.deepEqual(processed.sync_state?.fingerprint?.features, {
            'question-sharing': false,
            'consume-public-questions': false,
          });
          load.mockClear();
          await (await save()).run();
          expect(load).not.toHaveBeenCalled();
          assert.deepEqual(await selectQuestionByQid({ course_id: courseId, qid }), question);
        });
        await sync();
        assert.isNull((await selectQuestionByQid({ course_id: courseId, qid })).sync_errors);
      },
    );
  });

  it('rebuilds chunks on activation but preserves chunk revisions when only processing settings change', async () => {
    const before = await chunks.selectChunksForCourse(courseId);
    await withConfig({ chunksGenerator: false }, async () => {
      await (await save()).run();
      await features.disable('partial-course-sync');
      await sync();
      await withConfig({ chunksGenerator: true }, async () => {
        await sync();
        const after = await util.dumpTableWithSchema('chunks', ChunkSchema);
        const active = after.filter(({ superseded_at }) => superseded_at === null);
        assert.isNotEmpty(active);
        assert.lengthOf(active, before.length);
        assert.notIncludeMembers(
          active.map(({ uuid }) => uuid),
          before.map(({ uuid }) => uuid),
        );
        await features.enable('partial-course-sync');
        await sync();
        await withConfig(
          { externalGradingMaximumTimeout: config.externalGradingMaximumTimeout + 1 },
          async () => {
            await sync();
            assert.deepEqual(await util.dumpTableWithSchema('chunks', ChunkSchema), after);
          },
        );
      });
    });
  });

  it.each([true, false])(
    'publishes only the edited question version with chunksGenerator=%s',
    async (chunksGenerator) => {
      config.chunksGenerator = chunksGenerator;
      config.chunksConsumer = chunksGenerator;
      if (!chunksGenerator) await sync();
      config.chunksConsumerDirectory = path.join(fixture.baseDir, 'runtime');
      const before = await chunks.selectChunksForCourse(courseId);
      const question = await selectQuestionByQid({ course_id: courseId, qid });
      const other = await selectQuestionByQid({ course_id: courseId, qid: util.QUESTION_ID });
      const beforeVersions = await selectQuestionVersions(question.id);
      const otherVersions = await selectQuestionVersions(other.id);
      const load = vi.spyOn(courseDB, 'loadFullCourse');
      const plan = vi.spyOn(questionSync, 'getQuestionSyncPlan');
      const metadataBefore = await util.dumpTableWithSchema('questions', QuestionSchema);
      const operation = await save();
      let plansWhenPushed: number | undefined;
      await operation.run({
        beforeWrite: async (job) => {
          const exec = job.exec.bind(job);
          vi.spyOn(job, 'exec').mockImplementation(async (file, args, options) => {
            const result = await exec(file, args, options);
            if (file === 'git' && args[0] === 'push') plansWhenPushed = plan.mock.calls.length;
            return result;
          });
        },
      });
      assert.equal(plansWhenPushed, 0);
      expect(plan).toHaveBeenCalledTimes(1);
      assert.equal(await fs.readFile(filePath, 'utf8'), '<p>Updated</p>');
      expect(load).not.toHaveBeenCalled();
      assert.deepEqual(await util.dumpTableWithSchema('questions', QuestionSchema), metadataBefore);
      assert.equal(classifyEditOutcome((await operation.result()).data), 'success');
      assert.equal(
        (await selectCourseById(courseId)).commit_hash,
        await getCourseCommitHash(courseDir),
      );

      const versions = await selectQuestionVersions(question.id);
      assert.lengthOf(versions, beforeVersions.length + 1);
      const current = versions.at(-1)!;
      expect(current).toMatchObject({
        question_version: {
          commit_hash: await getCourseCommitHash(fixture.courseOriginDir),
          uses_chunks: chunksGenerator,
        },
        settings: { directory: qid, title: question.title },
        superseded_at: null,
      });
      assert.equal(versions.at(-2)!.superseded_at, current.created_at);
      assert.deepEqual(await selectQuestionVersions(other.id), otherVersions);

      const after = await chunks.selectChunksForCourse(courseId);
      if (chunksGenerator) {
        assert.lengthOf(after, before.length);
        const updated = after.find((chunk) => chunk.question_id === question.id)!;
        assert.equal(updated.commit_hash, await getCourseCommitHash(courseDir));
        assert.equal(await selectChunkCreationDate(updated.id), current.created_at);
        assert.isAbove(updated.size_compressed!, 0);
        assert.isAbove(updated.size_uncompressed!, 0);
        assert.notEqual(
          after.find((chunk) => chunk.question_id === question.id)!.uuid,
          before.find((chunk) => chunk.question_id === question.id)!.uuid,
        );
        assert.deepEqual(
          after.filter((chunk) => chunk.question_id !== question.id),
          before.filter((chunk) => chunk.question_id !== question.id),
        );
        await chunks.ensureChunksForCourseAsync(courseId, {
          type: 'question',
          questionId: question.id,
        });
        const runtimePath = chunks.getRuntimeDirectoryForCourse({ id: courseId, path: courseDir });
        assert.equal(
          await fs.readFile(path.join(runtimePath, 'questions', qid, 'question.html'), 'utf8'),
          '<p>Updated</p>',
        );
      } else {
        assert.deepEqual(after, before);
      }

      await sync();
      assert.deepEqual(await selectQuestionVersions(question.id), versions);
      assert.deepEqual(await selectQuestionVersions(other.id), otherVersions);
    },
  );

  it('versions both the template and its dependent after editing a template file', async () => {
    const dependentPath = path.join(
      fixture.courseOriginDir,
      'questions',
      util.QUESTION_ID,
      'info.json',
    );
    await fs.writeJson(dependentPath, { ...(await fs.readJson(dependentPath)), template: qid });
    await commitOriginAndSync(fixture, 'Use nested question as template');
    await sync();

    const template = await selectQuestionByQid({ course_id: courseId, qid });
    const dependent = await selectQuestionByQid({ course_id: courseId, qid: util.QUESTION_ID });
    const previousTemplate = await selectQuestionVersions(template.id);
    const previousDependent = await selectQuestionVersions(dependent.id);
    await (await save()).run();

    const commit = await getCourseCommitHash(fixture.courseOriginDir);
    const templateVersions = await selectQuestionVersions(template.id);
    const dependentVersions = await selectQuestionVersions(dependent.id);
    assert.lengthOf(templateVersions, previousTemplate.length + 1);
    assert.lengthOf(dependentVersions, previousDependent.length + 1);
    assert.equal(templateVersions.at(-1)!.question_version.commit_hash, commit);
    assert.equal(dependentVersions.at(-1)!.question_version.commit_hash, commit);
    await sync();
    assert.deepEqual(await selectQuestionVersions(dependent.id), dependentVersions);
  });

  it.each(['unknown revision', 'unexpected change', 'symlink'])(
    'uses full sync for %s',
    async (reason) => {
      if (reason === 'unknown revision') {
        await execute(sql.set_commit_hash, { courseId, hash: '0'.repeat(40) });
      }
      if (reason === 'symlink') {
        await fs.symlink(
          'infoCourse.json',
          path.join(fixture.courseOriginDir, 'metadata-alias.json'),
        );
        await commitOriginAndSync(fixture, 'Add metadata symlink');
        await sync();
      }
      const load = vi.spyOn(courseDB, 'loadFullCourse');
      const operation = await save();
      if (reason === 'unexpected change') {
        const write = operation.editor.write.bind(operation.editor);
        vi.spyOn(operation.editor, 'write').mockImplementation(async () => {
          const result = await write();
          assert.isNotNull(result);
          const courseInfoPath = path.join(courseDir, 'infoCourse.json');
          const info = await fs.readJson(courseInfoPath);
          await fs.writeJson(courseInfoPath, { ...info, title: 'Unexpected course edit' });
          result.pathsToAdd.push(courseInfoPath);
          return result;
        });
      }
      await operation.run();
      expect(load).toHaveBeenCalled();
      assert.equal(classifyEditOutcome((await operation.result()).data), 'success');
    },
  );

  it('restores missing content before checking eligibility and still uses content-only sync', async () => {
    const operation = await save();
    await fs.remove(filePath);
    const load = vi.spyOn(courseDB, 'loadFullCourse');
    await operation.run();
    assert.equal(await fs.readFile(filePath, 'utf8'), '<p>Updated</p>');
    expect(load).not.toHaveBeenCalled();
    assert.equal(classifyEditOutcome((await operation.result()).data), 'success');
  });

  it.each(['file', 'settings', 'rename'] as const)(
    'syncs a title-only %s edit with nested metadata without loading the course',
    async (mode) => {
      config.chunksGenerator = true;
      const sharingConfig = { checkSharingOnSync: true, features: { 'question-sharing': true } };
      await withConfig(sharingConfig, sync);
      const load = vi.spyOn(courseDB, 'loadFullCourse');
      const before = await util.dumpTableWithSchema('questions', QuestionSchema);
      const infoPath = path.join(path.dirname(filePath), 'info.json');
      const info = await fs.readJson(infoPath);
      const title = 'New title';
      const operation = await save(
        infoPath,
        JSON.stringify({ ...info, title }),
        mode === 'rename' ? { mode, title } : { mode },
      );
      await withConfig(sharingConfig, () => operation.run());
      expect(load).not.toHaveBeenCalled();
      assert.sameDeepMembers(
        await util.dumpTableWithSchema('questions', QuestionSchema),
        before.map((question) => (question.qid === qid ? { ...question, title } : question)),
      );
      assert.equal(
        (await selectCourseById(courseId)).commit_hash,
        await getCourseCommitHash(courseDir),
      );
      assert.equal(classifyEditOutcome((await operation.result()).data), 'success');
    },
  );

  it('syncs current question settings and catalogs together, restores defaults, and matches full sync', async () => {
    const infoPath = path.join(path.dirname(filePath), 'info.json');
    const original = await fs.readJson(infoPath);
    const changed = {
      ...original,
      title: 'Updated settings',
      tags: ['new-settings-tag'],
      topic: 'New settings topic',
      singleVariant: true,
      showCorrectAnswer: false,
      partialCredit: false,
      authors: [' editor@example.com ', 'editor@example.com'],
      comment: 'Updated question settings',
      dependencies: { clientFilesQuestionStyles: ['style.css'] },
      workspaceOptions: {
        image: 'prairielearn/workspace-vscode',
        port: 8080,
        home: '/home/student',
        args: ['code', '--port', '8080'],
        rewriteUrl: false,
        gradedFiles: ['answer.py'],
        enableNetworking: true,
        environment: { COURSE_NAME: 'test' },
      },
      externalGradingOptions: {
        image: 'prairielearn/grader-python',
        entrypoint: ['python3', 'test.py'],
        serverFilesCourse: [],
        timeout: config.externalGradingMaximumTimeout + 1,
        enableNetworking: true,
        environment: { TEST_MODE: '1' },
      },
    };
    await fs.outputFile(
      path.join(fixture.courseOriginDir, 'questions', qid, 'clientFilesQuestion/style.css'),
      'body { color: black; }',
    );
    await commitOriginAndSync(fixture, 'Add question stylesheet');
    await sync();
    const load = vi.spyOn(courseDB, 'loadFullCourse');
    const operation = await save(infoPath, JSON.stringify(changed));
    await operation.run();
    expect(load).not.toHaveBeenCalled();
    assert.include((await operation.result()).output, 'has been limited');
    const question = await selectQuestionByQid({ course_id: courseId, qid });
    const versions = await selectQuestionVersions(question.id);
    expect(versions.at(-1)!.settings).toMatchObject({
      title: 'Updated settings',
      partial_credit: false,
      single_variant: true,
    });
    const targeted = await metadataSnapshot();
    await util.syncCourseData(courseDir);
    (await metadataSnapshot()).forEach((rows, index) =>
      assert.sameDeepMembers<unknown>(rows, targeted[index]),
    );
    await sync();
    assert.deepEqual(await selectQuestionVersions(question.id), versions);
    load.mockClear();
    await (await save(infoPath, JSON.stringify(original))).run();
    expect(load).not.toHaveBeenCalled();
    const restored = await metadataSnapshot();
    await util.syncCourseData(courseDir);
    (await metadataSnapshot()).forEach((rows, index) =>
      assert.sameDeepMembers<unknown>(rows, restored[index]),
    );
  });

  it('syncs edits to deprecated question settings and matches full sync', async () => {
    const originPath = path.join(fixture.courseOriginDir, 'questions', qid, 'info.json');
    const info = {
      ...(await fs.readJson(originPath)),
      workspaceOptions: { image: 'prairielearn/workspace-vscode' },
      externalGradingOptions: { image: 'prairielearn/grader-python' },
    };
    await fs.writeJson(originPath, info);
    await commitOriginAndSync(fixture, 'Configure workspace and grader images');
    await sync();
    const load = vi.spyOn(courseDB, 'loadFullCourse');
    await (
      await save(
        path.join(path.dirname(filePath), 'info.json'),
        JSON.stringify({
          ...info,
          dependencies: { coreStyles: ['colors.css'], coreScripts: ['PrairieUtil.js'] },
          workspaceOptions: { ...info.workspaceOptions, syncIgnore: ['scratch.txt'] },
          externalGradingOptions: { ...info.externalGradingOptions, enabled: true },
        }),
      )
    ).run();
    expect(load).not.toHaveBeenCalled();
    const targeted = await selectQuestionByQid({ course_id: courseId, qid });
    await util.syncCourseData(courseDir);
    assert.deepEqual(targeted, await selectQuestionByQid({ course_id: courseId, qid }));
  });

  it('uses full sync to record semantic errors in settings without applying invalid metadata', async () => {
    const originPath = path.join(fixture.courseOriginDir, 'questions', qid, 'info.json');
    const original = await fs.readJson(originPath);
    const info = {
      ...original,
      gradingMethod: 'External',
      externalGradingOptions: { image: 'prairielearn/grader-python' },
    };
    await fs.writeJson(originPath, info);
    await commitOriginAndSync(fixture, 'Enable external grading');
    await sync();
    const before = await selectQuestionByQid({ course_id: courseId, qid });
    const { externalGradingOptions: _options, ...withoutOptions } = info;
    const load = vi.spyOn(courseDB, 'loadFullCourse');
    await expect(
      (
        await save(
          path.join(path.dirname(filePath), 'info.json'),
          JSON.stringify({ ...withoutOptions, singleVariant: true }),
        )
      ).run(),
    ).rejects.toThrow('One or more JSON files');
    expect(load).toHaveBeenCalled();
    const after = await selectQuestionByQid({ course_id: courseId, qid });
    assert.equal(after.single_variant, before.single_variant);
    assert.equal(after.external_grading_image, before.external_grading_image);
    assert.include(after.sync_errors!, 'externalGradingOptions');
  });

  it('fully syncs question metadata and preserves JSON errors during content saves', async () => {
    const jsonPath = path.join(path.dirname(filePath), 'info.json');
    const info = await fs.readJson(jsonPath);
    const load = vi.spyOn(courseDB, 'loadFullCourse');
    const operation = await save(
      jsonPath,
      JSON.stringify({
        ...info,
        title: 'Changed title',
        singleVariant: true,
        gradingMethod: 'Manual',
      }),
    );
    await operation.run();
    expect(load).toHaveBeenCalledOnce();
    assert.equal((await selectQuestionByQid({ course_id: courseId, qid })).title, 'Changed title');

    load.mockClear();
    const invalid = await save(jsonPath, 'invalid JSON');
    await expect(invalid.run()).rejects.toThrow('One or more JSON files contained errors');
    expect(load).toHaveBeenCalledOnce();
    assert.isNotNull((await selectQuestionByQid({ course_id: courseId, qid })).sync_errors);
    assert.equal(classifyEditOutcome((await invalid.result()).data), 'sync_json_errors');
    const withErrors = await selectQuestionByQid({ course_id: courseId, qid });
    load.mockClear();
    const content = await save();
    await content.run();
    expect(load).not.toHaveBeenCalled();
    assert.deepEqual(await selectQuestionByQid({ course_id: courseId, qid }), withErrors);
  });

  it('uses full sync to remove a diagnostic question row after its directory is deleted', async () => {
    const originQuestion = path.join(fixture.courseOriginDir, 'questions', qid);
    const gitOptions = { cwd: fixture.courseOriginDir };
    await fs.remove(path.join(originQuestion, 'info.json'));
    await execa('git', ['commit', '-am', 'Remove question metadata'], gitOptions);
    await sync();
    const question = await selectQuestionByQid({ course_id: courseId, qid });
    assert.include(question.sync_errors!, 'Missing JSON file');

    await fs.remove(originQuestion);
    await execa('git', ['commit', '-am', 'Remove the remaining question files'], gitOptions);
    await sync();
    assert.isNull(await selectOptionalQuestionByQid({ course_id: courseId, qid }));
    assert.equal(
      (await selectCourseById(courseId)).commit_hash,
      await getCourseCommitHash(fixture.courseOriginDir),
    );
  });

  it('recovers pending metadata atomically while preserving unrelated question errors', async () => {
    config.chunksGenerator = true;
    const otherPath = path.join(courseDir, 'questions', util.QUESTION_ID, 'info.json');
    const other = await fs.readJson(otherPath);
    await expect(
      (await save(otherPath, JSON.stringify({ ...other, title: 123 }))).run(),
    ).rejects.toThrow('One or more JSON files');
    const infoPath = path.join(path.dirname(filePath), 'info.json');
    const original = await fs.readJson(infoPath);
    const pending = {
      ...original,
      singleVariant: true,
      tags: ['numeric', 'recovery-tag'],
      topic: 'Recovery topic',
    };
    await expect(
      (await save(infoPath, JSON.stringify({ ...pending, title: 123 }))).run(),
    ).rejects.toThrow('One or more JSON files');
    const beforeMetadata = await metadataSnapshot();
    const before = beforeMetadata[3];
    const beforeChunks = await util.dumpTableWithSchema('chunks', ChunkSchema);
    const previousCommit = (await selectCourseById(courseId)).commit_hash;
    assert.isFalse((await selectQuestionByQid({ course_id: courseId, qid })).single_variant);
    const fixed = JSON.stringify({ ...pending, title: 'Recovered title' });
    const load = vi.spyOn(courseDB, 'loadFullCourse');
    const recoveringQuestion = await selectQuestionByQid({ course_id: courseId, qid });
    const versionsBeforeRecovery = await selectQuestionVersions(recoveringQuestion.id);
    const checkpoint = vi
      .spyOn(courseModel, 'publishCourseSyncState')
      .mockRejectedValueOnce(new Error('Checkpoint failed'));
    await expect((await save(infoPath, fixed)).run()).rejects.toThrow('Checkpoint failed');
    assert.deepEqual(await selectQuestionVersions(recoveringQuestion.id), versionsBeforeRecovery);
    assert.deepEqual(await metadataSnapshot(), beforeMetadata);
    assert.deepEqual(await util.dumpTableWithSchema('chunks', ChunkSchema), beforeChunks);
    assert.equal((await selectCourseById(courseId)).commit_hash, previousCommit);
    checkpoint.mockRestore();
    await (await save(infoPath, fixed)).run();
    expect(load).not.toHaveBeenCalled();
    const recovered = await selectQuestionByQid({ course_id: courseId, qid });
    assert.equal(recovered.title, 'Recovered title');
    assert.isTrue(recovered.single_variant);
    assert.isNull(recovered.sync_errors);
    assert.sameMembers(
      (await selectTagsByQuestionId(recovered.id)).map((tag) => tag.name),
      pending.tags,
    );
    assert.equal(
      (await selectTopicsByCourseId(courseId)).find((topic) => topic.id === recovered.topic_id)
        ?.name,
      pending.topic,
    );
    assert.sameDeepMembers(
      await util.dumpTableWithSchema('questions', QuestionSchema),
      before.map((question) => (question.qid === qid ? recovered : question)),
    );
    assert.equal(
      (await selectCourseById(courseId)).commit_hash,
      await getCourseCommitHash(courseDir),
    );

    await (
      await save(
        infoPath,
        JSON.stringify({
          ...pending,
          title: recovered.title,
          tags: original.tags,
          topic: original.topic,
        }),
      )
    ).run();
    const [pendingTags, pendingTopics] = await metadataSnapshot();
    assert.include(
      pendingTags.map((tag) => tag.name),
      'recovery-tag',
    );
    assert.include(
      pendingTopics.map((topic) => topic.name),
      pending.topic,
    );

    await (await save(otherPath, JSON.stringify(other))).run();
    expect(load).not.toHaveBeenCalled();
    const [finalTags, finalTopics] = await metadataSnapshot();
    assert.notInclude(
      finalTags.map((tag) => tag.name),
      'recovery-tag',
    );
    assert.notInclude(
      finalTopics.map((topic) => topic.name),
      pending.topic,
    );
  });

  it.each([
    ['Internal', 'External'],
    ['External', 'Internal'],
    ['External', 'Manual'],
    ['Manual', 'External'],
    ['Manual', 'Internal'],
    ['Internal', 'Manual'],
  ] as const)(
    'syncs %s → %s and recovers the reverse transition after a failed sync',
    async (originalMethod, editedMethod) => {
      const infoPath = path.join(path.dirname(filePath), 'info.json');
      const questionFile = path.relative(courseDir, infoPath);
      const originPath = path.join(fixture.courseOriginDir, questionFile);
      const info = await fs.readJson(infoPath);
      const metadata = (gradingMethod: typeof originalMethod) => ({
        ...info,
        gradingMethod,
        externalGradingOptions:
          gradingMethod === 'External' ? { image: 'prairielearn/grader-python' } : undefined,
      });
      await fs.writeJson(originPath, metadata(originalMethod));
      const assessmentFile = await writeDependentAssessment('grading', [{ id: qid, points: 10 }]);
      await commitOriginAndSync(fixture, 'Set up assessment and question grading', [
        assessmentFile,
        questionFile,
      ]);
      await sync();

      const assessment = (await util.dumpTableWithSchema('assessments', AssessmentSchema)).find(
        ({ tid }) => tid === 'grading',
      )!;
      const getQuestion = () => selectQuestionByQid({ course_id: courseId, qid });
      const load = vi.spyOn(courseDB, 'loadFullCourse');
      const verifyPartialSave = async (method: typeof originalMethod) => {
        expect(load).not.toHaveBeenCalled();
        const question = await getQuestion();
        const getLink = () =>
          selectAssessmentQuestionByQuestionId({
            assessment_id: assessment.id,
            question_id: question.id,
          });
        const link = await getLink();
        assert.equal(question.grading_method, method);
        assert.equal(
          question.external_grading_image,
          method === 'External' ? 'prairielearn/grader-python' : null,
        );
        assert.isNull(question.sync_errors);
        assert.equal(link.max_manual_points, method === 'Manual' ? 10 : 0);
        assert.equal(link.max_auto_points, method === 'Manual' ? 0 : 10);
        await sync();
        assert.deepEqual(await getQuestion(), question);
        assert.deepEqual(await getLink(), link);
      };

      const edit = await save(infoPath, JSON.stringify(metadata(editedMethod)), {
        mode: 'settings',
      });
      await edit.run({ questionAssessmentEdit: infoPath });
      await verifyPartialSave(editedMethod);

      await fs.writeJson(originPath, { ...metadata(originalMethod), title: 123 });
      await execa('git', ['commit', '-am', 'Change grading method with invalid title'], {
        cwd: fixture.courseOriginDir,
      });
      await sync();
      const failed = await getQuestion();
      assert.isNotNull(failed.sync_errors);
      assert.equal(failed.grading_method, editedMethod);

      load.mockClear();
      await (await save(infoPath, JSON.stringify(metadata(originalMethod)))).run();
      await verifyPartialSave(originalMethod);
    },
  );

  it.each([
    { label: 'public with an active link', shareSourcePublicly: true, unapplied: false },
    { label: 'public with an unapplied reference', shareSourcePublicly: true, unapplied: true },
    { label: 'private with an unapplied reference', shareSourcePublicly: false, unapplied: true },
  ])(
    'revalidates assessment sharing when its private question recovers ($label)',
    async ({ shareSourcePublicly, unapplied }) => {
      await withConfig(
        { features: { 'question-sharing': true }, checkSharingOnSync: true },
        async () => {
          const infoPath = path.join(path.dirname(filePath), 'info.json');
          const origin = fixture.courseOriginDir;
          const external = { ...(await fs.readJson(infoPath)), gradingMethod: 'External' };
          await fs.writeJson(path.join(origin, path.relative(courseDir, infoPath)), external);

          const assessmentPath = path.join(
            origin,
            'courseInstances',
            util.COURSE_INSTANCE_ID,
            'assessments',
            util.ASSESSMENT_ID,
            'infoAssessment.json',
          );
          await fs.writeJson(assessmentPath, {
            ...(await fs.readJson(assessmentPath)),
            shareSourcePublicly,
            zones: [
              {
                questions: [
                  {
                    id: qid,
                    points: 10,
                    alternatives: unapplied ? [{ id: 'missing-question' }] : undefined,
                  },
                ],
              },
            ],
          });
          await execa(
            'git',
            ['commit', '-am', 'Reference the invalid question in the assessment'],
            { cwd: origin },
          );
          await sync();

          const question = await selectQuestionByQid({ course_id: courseId, qid });
          assert.include(question.sync_errors!, 'externalGradingOptions');
          const [assessment] = await util.dumpTableWithSchema('assessments', AssessmentSchema);
          const semanticError = 'Cannot specify both "alternatives" and "id"';
          if (unapplied) {
            assert.include(assessment.sync_errors!, semanticError);
            assert.notInclude(assessment.sync_errors!, 'not publicly shared');
            assert.isFalse(assessment.share_source_publicly);
            const links = await util.dumpTableWithSchema(
              'assessment_questions',
              AssessmentQuestionSchema,
            );
            assert.isFalse(
              links.some(
                (link) =>
                  link.assessment_id === assessment.id &&
                  link.question_id === question.id &&
                  !link.deleted_at,
              ),
            );
          } else {
            assert.isNull(assessment.sync_errors);
          }

          const edit = await save(
            infoPath,
            JSON.stringify({
              ...external,
              externalGradingOptions: { image: 'prairielearn/grader-python' },
            }),
          );
          const [result] = await Promise.allSettled([edit.run()]);
          assert.equal(result.status, shareSourcePublicly ? 'rejected' : 'fulfilled');
          const job = await edit.result();
          assert.equal(
            classifyEditOutcome(job.data),
            shareSourcePublicly ? 'sync_json_errors' : 'success',
          );
          assert.include(
            job.output,
            shareSourcePublicly ? 'Using full course sync' : 'Syncing question changes',
          );
          const published = await getCourseCommitHash(origin);
          assert.equal((await selectCourseById(courseId)).commit_hash, published);
          const repaired = await selectQuestionByQid({ course_id: courseId, qid });
          assert.isNull(repaired.sync_errors);
          assert.equal(repaired.grading_method, 'External');
          const afterSave = await selectAssessmentById(assessment.id);
          if (shareSourcePublicly) {
            assert.include(
              afterSave.sync_errors!,
              'contains questions which are not publicly shared',
            );
          } else {
            assert.equal(afterSave.sync_errors, assessment.sync_errors);
          }
          if (unapplied) assert.include(afterSave.sync_errors!, semanticError);

          await sync();
          assert.equal((await selectCourseById(courseId)).commit_hash, published);
          assert.equal(
            (await selectAssessmentById(assessment.id)).sync_errors,
            afterSave.sync_errors,
          );
        },
      );
    },
  );

  it('retains validation errors and unapplied fields when question recovery is still invalid', async () => {
    const infoPath = path.join(path.dirname(filePath), 'info.json');
    const original = await fs.readJson(infoPath);
    await expect(
      (
        await save(infoPath, JSON.stringify({ ...original, title: 123, singleVariant: true }))
      ).run(),
    ).rejects.toThrow('One or more JSON files');
    const load = vi.spyOn(courseDB, 'loadFullCourse');
    const operation = await save(
      infoPath,
      JSON.stringify({
        ...original,
        title: 'Valid title',
        singleVariant: true,
        gradingMethod: 'External',
      }),
    );
    await expect(operation.run()).rejects.toThrow('One or more JSON files');
    expect(load).not.toHaveBeenCalled();
    const question = await selectQuestionByQid({ course_id: courseId, qid });
    assert.equal(question.title, original.title);
    assert.isFalse(question.single_variant);
    assert.include(question.sync_errors!, 'externalGradingOptions');
    assert.equal(classifyEditOutcome((await operation.result()).data), 'sync_json_errors');
    assert.equal(
      (await selectCourseById(courseId)).commit_hash,
      await getCourseCommitHash(courseDir),
    );
  });

  async function writeDependentAssessment(
    tid: string,
    questions: ZoneAssessmentJsonInput['questions'],
    numberChoose?: number,
  ) {
    const relativePath = path.join(
      'courseInstances',
      util.COURSE_INSTANCE_ID,
      'assessments',
      tid,
      'infoAssessment.json',
    );
    const source = path.join(
      fixture.courseOriginDir,
      'courseInstances',
      util.COURSE_INSTANCE_ID,
      'assessments',
      util.ASSESSMENT_ID,
      'infoAssessment.json',
    );
    const original = await fs.readJson(source);
    await fs.outputJson(path.join(fixture.courseOriginDir, relativePath), {
      ...original,
      uuid: randomUUID(),
      zones: [{ questions, numberChoose }],
    });
    return relativePath;
  }

  it('recalculates grading points for linked assessments and rolls back a failed application', async () => {
    await withConfig(
      {
        checkSharingOnSync: true,
        features: { 'question-sharing': true, 'partial-course-sync': true },
      },
      async () => {
        const implicitFile = await writeDependentAssessment('implicit-points', [
          { id: qid, points: 10 },
        ]);
        const explicitFile = await writeDependentAssessment('explicit-points', [
          { id: qid, autoPoints: 7, manualPoints: 3 },
        ]);
        await commitOriginAndSync(fixture, 'Add assessments using the local question', [
          implicitFile,
          explicitFile,
        ]);
        await sync();
        const question = await selectQuestionByQid({ course_id: courseId, qid });
        const assessments = await util.dumpTableWithSchema('assessments', AssessmentSchema);
        const implicit = assessments.find(({ tid }) => tid === 'implicit-points')!;
        const explicit = assessments.find(({ tid }) => tid === 'explicit-points')!;
        const link = (assessment_id: string) =>
          selectAssessmentQuestionByQuestionId({ assessment_id, question_id: question.id });
        const beforeImplicit = await link(implicit.id);
        const beforeExplicit = await link(explicit.id);
        const unrelated = assessments.find(({ tid }) => tid === util.ASSESSMENT_ID)!;
        const infoPath = path.join(path.dirname(filePath), 'info.json');
        const info = await fs.readJson(infoPath);
        const metadata = JSON.stringify({
          ...info,
          title: 'Manually graded question',
          gradingMethod: 'Manual',
        });
        const oldHash = (await selectCourseById(courseId)).commit_hash;
        const load = vi.spyOn(courseDB, 'loadFullCourse');
        const write = vi.spyOn(assessmentSync, 'syncAssessmentEdit');
        write.mockImplementationOnce(async () => {
          assert.equal(
            (await selectQuestionByQid({ course_id: courseId, qid })).grading_method,
            'Manual',
          );
          throw new Error('Dependent assessment write failed');
        });
        await expect(
          (await save(infoPath, metadata, { mode: 'settings' })).run({
            questionAssessmentEdit: infoPath,
          }),
        ).rejects.toThrow('Dependent assessment write failed');
        assert.equal(
          (await selectQuestionByQid({ course_id: courseId, qid })).grading_method,
          question.grading_method,
        );
        assert.deepEqual(await link(implicit.id), beforeImplicit);
        assert.equal((await selectCourseById(courseId)).commit_hash, oldHash);
        assert.notEqual(await getCourseCommitHash(fixture.courseOriginDir), oldHash);

        await (
          await save(infoPath, metadata, { mode: 'settings' })
        ).run({ questionAssessmentEdit: infoPath });
        expect(load).not.toHaveBeenCalled();
        assert.deepEqual(await link(implicit.id), {
          ...beforeImplicit,
          max_auto_points: 0,
          max_manual_points: 10,
        });
        assert.deepEqual(await link(explicit.id), beforeExplicit);
        assert.deepEqual(
          (await util.dumpTableWithSchema('assessments', AssessmentSchema)).find(
            ({ id }) => id === unrelated.id,
          ),
          unrelated,
        );
        assert.equal(
          (await selectCourseById(courseId)).commit_hash,
          await getCourseCommitHash(fixture.courseOriginDir),
        );
        await withConfig({ features: { ...config.features, 'partial-course-sync': false } }, sync);
        assert.deepEqual(await link(implicit.id), {
          ...beforeImplicit,
          max_auto_points: 0,
          max_manual_points: 10,
        });
        assert.deepEqual(await link(explicit.id), beforeExplicit);
      },
    );
  });

  it('preserves compatible preference overrides and falls back when an alternative becomes invalid', async () => {
    const infoPath = path.join(path.dirname(filePath), 'info.json');
    const metadata = await fs.readJson(infoPath);
    const num = { type: 'number', default: 1, enum: [1, 2] };
    const questionFile = path.relative(courseDir, infoPath);
    await fs.writeJson(path.join(fixture.courseOriginDir, questionFile), {
      ...metadata,
      preferences: { num },
    });
    const assessmentFile = await writeDependentAssessment(
      'preferences',
      [{ alternatives: [{ id: qid, points: 10, preferences: { num: 2 } }] }],
      0,
    );
    const instancePath = path.join(
      'courseInstances',
      util.COURSE_INSTANCE_ID,
      'infoCourseInstance.json',
    );
    const instanceFile = path.join(fixture.courseOriginDir, instancePath);
    const instance = await fs.readJson(instanceFile);
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const endDate = format(new Date(now + 60_000), "yyyy-MM-dd'T'HH:mm:ss");
    await fs.writeJson(instanceFile, { ...instance, allowAccess: [{ endDate }] });
    await execa('git', ['add', questionFile, assessmentFile, instancePath], {
      cwd: fixture.courseOriginDir,
    });
    await execa('git', ['commit', '-m', 'Add compatible preference override'], {
      cwd: fixture.courseOriginDir,
    });
    await sync();

    const assessment = (await util.dumpTableWithSchema('assessments', AssessmentSchema)).find(
      ({ tid }) => tid === 'preferences',
    )!;
    assert.include(assessment.sync_warnings!, '"numberChoose" is 0');
    const question = await selectQuestionByQid({ course_id: courseId, qid });
    const link = () =>
      selectAssessmentQuestionByQuestionId({
        assessment_id: assessment.id,
        question_id: question.id,
      });
    const before = await link();
    const load = vi.spyOn(courseDB, 'loadFullCourse');
    const write = vi.spyOn(assessmentSync, 'syncAssessmentEdit');
    const valid = await save(
      infoPath,
      JSON.stringify({ ...metadata, preferences: { num: { ...num, default: 2 } } }),
      { mode: 'settings' },
    );
    await valid.run({ questionAssessmentEdit: infoPath });
    expect(load).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    assert.deepEqual(await link(), before);
    assert.deepEqual(before.preferences, { num: 2 });
    assert.equal(
      (await selectQuestionByQid({ course_id: courseId, qid })).preferences_schema?.num.default,
      2,
    );

    clock.mockReturnValue(now + 120_000);
    await (
      await save(infoPath, JSON.stringify({ ...metadata, preferences: { num } }), {
        mode: 'settings',
      })
    ).run({ questionAssessmentEdit: infoPath });
    expect(load).not.toHaveBeenCalled();
    expect(write).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ syncStructure: false }),
    );
    assert.notInclude(
      (await selectAssessmentById(assessment.id)).sync_warnings!,
      '"numberChoose" is 0',
    );
    assert.deepEqual(await link(), before);

    const incompatible = await save(
      infoPath,
      JSON.stringify({ ...metadata, preferences: { num: { ...num, enum: [1] } } }),
      { mode: 'settings' },
    );
    await expect(incompatible.run({ questionAssessmentEdit: infoPath })).rejects.toThrow(
      'One or more JSON files',
    );
    expect(load).toHaveBeenCalledOnce();
    assert.equal(classifyEditOutcome((await incompatible.result()).data), 'sync_json_errors');
    assert.include(
      (await util.dumpTableWithSchema('assessments', AssessmentSchema)).find(
        ({ id }) => id === assessment.id,
      )!.sync_errors!,
      'preferences/num',
    );
    assert.deepEqual(await link(), before);
  });

  it('preserves an existing assessment syntax error when editing or creating a question', async () => {
    const assessmentFile = await writeDependentAssessment('broken-json', [{ id: qid, points: 10 }]);
    await commitOriginAndSync(fixture, 'Link an assessment to the question', [assessmentFile]);
    const assessmentPath = path.join(fixture.courseOriginDir, assessmentFile);
    const json = await fs.readFile(assessmentPath, 'utf8');
    await fs.writeFile(assessmentPath, json.trimEnd().slice(0, -1));
    await execa('git', ['commit', '-am', 'Remove the closing brace'], {
      cwd: fixture.courseOriginDir,
    });
    await sync();

    const getAssessment = async () =>
      (await util.dumpTableWithSchema('assessments', AssessmentSchema)).find(
        ({ tid }) => tid === 'broken-json',
      )!;
    const before = await getAssessment();
    assert.include(before.sync_errors!, 'Error parsing JSON');
    const question = await selectQuestionByQid({ course_id: courseId, qid });
    const getLink = () =>
      selectAssessmentQuestionByQuestionId({
        assessment_id: before.id,
        question_id: question.id,
      });
    const beforeLink = await getLink();

    const infoPath = path.join(path.dirname(filePath), 'info.json');
    const metadata = await fs.readJson(infoPath);
    const load = vi.spyOn(courseDB, 'loadFullCourse');
    const edit = await save(infoPath, JSON.stringify({ ...metadata, gradingMethod: 'Manual' }), {
      mode: 'settings',
    });
    await edit.run({ questionAssessmentEdit: infoPath });

    const course = await selectCourseById(courseId);
    const create = new QuestionAddEditor({
      locals: { course, user, authz_data: { has_course_permission_edit: true, authn_user: user } },
      qid: 'unrelated-question',
      title: 'Unrelated question',
    });
    await create.executeWithServerJob(await create.prepareServerJob());

    expect(load).not.toHaveBeenCalled();
    assert.equal(
      (await selectQuestionByQid({ course_id: courseId, qid: 'unrelated-question' })).uuid,
      create.uuid,
    );
    assert.equal(
      (await selectQuestionByQid({ course_id: courseId, qid })).grading_method,
      'Manual',
    );
    assert.deepEqual(await getAssessment(), before);
    assert.deepEqual(await getLink(), beforeLink);

    await fs.writeFile(assessmentPath, json);
    await execa('git', ['commit', '-am', 'Restore the closing brace'], {
      cwd: fixture.courseOriginDir,
    });
    await sync();
    assert.isNull((await getAssessment()).sync_errors);
    assert.equal((await getLink()).max_manual_points, 10);
  });

  it('falls back to full sync for an errored assessment without a question link', async () => {
    const infoPath = path.join(path.dirname(filePath), 'info.json');
    const metadata = await fs.readJson(infoPath);
    const assessmentFile = await writeDependentAssessment('unlinked-preferences', [
      { alternatives: [{ id: qid, points: 10, preferences: { num: 2 } }] },
    ]);
    await execa('git', ['add', assessmentFile], { cwd: fixture.courseOriginDir });
    await execa('git', ['commit', '-m', 'Add assessment with an invalid override'], {
      cwd: fixture.courseOriginDir,
    });
    await sync();

    const getAssessment = async () =>
      (await util.dumpTableWithSchema('assessments', AssessmentSchema)).find(
        ({ tid }) => tid === 'unlinked-preferences',
      )!;
    const assessment = await getAssessment();
    assert.isNotNull(assessment.sync_errors);
    assert.isFalse(
      (await util.dumpTableWithSchema('assessment_questions', AssessmentQuestionSchema)).some(
        ({ assessment_id }) => assessment_id === assessment.id,
      ),
    );
    const load = vi.spyOn(courseDB, 'loadFullCourse');
    const operation = await save(
      infoPath,
      JSON.stringify({
        ...metadata,
        preferences: { num: { type: 'number', default: 1 } },
      }),
      { mode: 'settings' },
    );
    await operation.run({ questionAssessmentEdit: infoPath });
    expect(load).toHaveBeenCalledOnce();
    assert.isNull((await getAssessment()).sync_errors);
    const question = await selectQuestionByQid({ course_id: courseId, qid });
    const link = await selectAssessmentQuestionByQuestionId({
      assessment_id: assessment.id,
      question_id: question.id,
    });
    assert.deepEqual(link.preferences, { num: 2 });
  });

  it.each([
    {
      source: 'the saved question',
      preferences: { num: { type: 'number' as const, default: 1 } },
      overrides: { num: 2 },
      invalidFields: { title: 123 },
      assessmentError: 'does not define a preferences schema',
    },
    {
      source: 'the failed metadata only',
      preferences: undefined,
      overrides: undefined,
      invalidFields: { preferences: { num: { type: 'number', default: 1, enum: [2] } } },
      assessmentError: 'preferences/num',
    },
  ])(
    'uses full sync to recover dependent assessments when preferences exist in $source',
    async ({ preferences, overrides, invalidFields, assessmentError }) => {
      const infoPath = path.join(path.dirname(filePath), 'info.json');
      const valid = { ...(await fs.readJson(infoPath)), preferences };
      if (preferences) await (await save(infoPath, JSON.stringify(valid))).run();
      const assessmentPath = path.join(
        courseDir,
        'courseInstances',
        util.COURSE_INSTANCE_ID,
        'assessments',
        util.ASSESSMENT_ID,
        'infoAssessment.json',
      );
      const assessment = await fs.readJson(assessmentPath);
      await (
        await save(
          assessmentPath,
          JSON.stringify({
            ...assessment,
            zones: [{ questions: [{ id: qid, points: 10, preferences: overrides }] }],
          }),
        )
      ).run();
      const selectedAssessment = async () =>
        (await util.dumpTableWithSchema('assessments', AssessmentSchema)).find(
          (a) => a.tid === util.ASSESSMENT_ID,
        )!;
      assert.isNull((await selectedAssessment()).sync_errors);
      await expect(
        (await save(infoPath, JSON.stringify({ ...valid, ...invalidFields }))).run(),
      ).rejects.toThrow('One or more JSON files');
      assert.include((await selectedAssessment()).sync_errors!, assessmentError);
      const failed = await selectQuestionByQid({ course_id: courseId, qid });
      assert.deepEqual(failed.preferences_schema, preferences ?? null);
      const load = vi.spyOn(courseDB, 'loadFullCourse');
      await (await save(infoPath, JSON.stringify({ ...valid, title: 'Recovered title' }))).run();
      expect(load).toHaveBeenCalled();
      const recovered = await selectQuestionByQid({ course_id: courseId, qid });
      assert.equal(recovered.title, 'Recovered title');
      assert.isNull(recovered.sync_errors);
      assert.isNull((await selectedAssessment()).sync_errors);
    },
  );

  it('uses full sync when a question in a sharing set still has errors during recovery', async () => {
    await withConfig(
      { features: { 'question-sharing': true }, checkSharingOnSync: true },
      async () => {
        const courseInfoPath = path.join(courseDir, 'infoCourse.json');
        const courseInfo = await fs.readJson(courseInfoPath);
        await (
          await save(
            courseInfoPath,
            JSON.stringify({
              ...courseInfo,
              sharingSets: [{ name: 'shared', description: 'Shared questions' }],
            }),
          )
        ).run();
        const infoPath = path.join(path.dirname(filePath), 'info.json');
        const original = await fs.readJson(infoPath);
        const shared = { ...original, sharingSets: ['shared'] };
        await (await save(infoPath, JSON.stringify(shared))).run();
        const question = await selectQuestionByQid({ course_id: courseId, qid });
        const memberships = () =>
          selectSharingSetsForQuestion({ course_id: courseId, question_id: question.id });
        assert.isTrue((await memberships())[0].in_set);
        const missingSet = { ...shared, sharingSets: ['shared', 'missing'] };
        await expect((await save(infoPath, JSON.stringify(missingSet))).run()).rejects.toThrow(
          'One or more JSON files',
        );
        assert.include(
          (await selectQuestionByQid({ course_id: courseId, qid })).sync_errors!,
          'Sharing set missing does not exist',
        );
        const before = await getCourseCommitHash(fixture.courseOriginDir);
        const loadFullCourse = courseDB.loadFullCourse;
        const load = vi
          .spyOn(courseDB, 'loadFullCourse')
          .mockImplementationOnce(async (...args) => {
            assert.equal(await getCourseCommitHash(fixture.courseOriginDir), before);
            return await loadFullCourse(...args);
          });
        await expect(
          (await save(infoPath, JSON.stringify({ ...missingSet, title: 'Retitled' }))).run(),
        ).rejects.toThrow('One or more JSON files');
        expect(load).toHaveBeenCalledOnce();
        load.mockClear();
        await expect(
          (
            await save(
              infoPath,
              JSON.stringify({ ...original, title: 'Recovered title', gradingMethod: 'External' }),
            )
          ).run(),
        ).rejects.toThrow('One or more JSON files');
        expect(load).toHaveBeenCalled();
        assert.isTrue((await memberships())[0].in_set);
      },
    );
  });

  async function metadataSnapshot() {
    return await Promise.all([
      util.dumpTableWithSchema('tags', TagSchema),
      util.dumpTableWithSchema('topics', TopicSchema),
      util.dumpTableWithSchema('question_tags', QuestionTagSchema),
      util.dumpTableWithSchema('questions', QuestionSchema),
    ]);
  }

  it.each(['tags', 'topic'] as const)(
    'matches full sync through the %s lifecycle and error recovery',
    async (field) => {
      const infoPath = path.join(path.dirname(filePath), 'info.json');
      const load = vi.spyOn(courseDB, 'loadFullCourse');
      const values =
        field === 'tags'
          ? [['test', 'numeric', 'zz-new', 'zz-new'], []]
          : ['zz-new-topic', '', 'Another test'];
      for (const [index, value] of values.entries()) {
        const info = await fs.readJson(infoPath);
        if (index === 1) {
          // oxlint-disable-next-line vitest/no-conditional-expect -- Exercise recovery on removal, and ordinary saves on the other lifecycle steps.
          await expect(
            (await save(infoPath, JSON.stringify({ ...info, title: 123, [field]: value }))).run(),
          ).rejects.toThrow('One or more JSON files');
          load.mockClear();
        }
        const operation = await save(
          infoPath,
          JSON.stringify({ ...info, title: 'Updated alongside metadata', [field]: value }),
          { mode: 'settings' },
        );
        await operation.run();
        assert.equal(load.mock.calls.length, 0);
        assert.equal(classifyEditOutcome((await operation.result()).data), 'success');
        const targeted = await metadataSnapshot();
        await util.syncCourseData(courseDir);
        await sync();
        const full = await metadataSnapshot();
        targeted.forEach((rows, index) => assert.sameDeepMembers<unknown>(rows, full[index]));
        load.mockClear();
      }
    },
  );

  it('rolls back catalogs and associations when a metadata update fails', async () => {
    const before = await metadataSnapshot();
    const previousCommit = (await selectCourseById(courseId)).commit_hash;
    vi.spyOn(questionModel, 'syncQuestionTopic').mockRejectedValue(
      new Error('Topic update failed'),
    );
    const operation = await save(
      path.join(path.dirname(filePath), 'info.json'),
      JSON.stringify({
        ...(await fs.readJson(path.join(path.dirname(filePath), 'info.json'))),
        tags: ['new-tag'],
        topic: 'New topic',
        title: 'New title',
      }),
      { mode: 'settings' },
    );
    await expect(operation.run()).rejects.toThrow('Topic update failed');
    const after = await metadataSnapshot();
    before.forEach((rows, index) => assert.sameDeepMembers<unknown>(rows, after[index]));
    assert.equal((await selectCourseById(courseId)).commit_hash, previousCommit);
    assert.equal(classifyEditOutcome((await operation.result()).data), 'sync_failed');
  });

  it('refreshes eligibility after acquiring the lock instead of trusting the request snapshot', async () => {
    const operation = await save();
    await execute(sql.set_commit_hash, { courseId, hash: null });
    const load = vi.spyOn(courseDB, 'loadFullCourse');
    await operation.run();
    expect(load).toHaveBeenCalled();
  });

  it('rejects a changed course directory before mutation', async () => {
    const operation = await save();
    const newCoursePath = path.join(fixture.baseDir, 'moved');
    const newFilePath = path.join(newCoursePath, 'questions', qid, 'question.html');
    await fs.outputFile(newFilePath, '<p>New directory content</p>');
    await updateCourseColumn({
      courseId,
      columnName: 'path',
      value: newCoursePath,
      authnUserId: user.id,
    });
    const load = vi.spyOn(courseDB, 'loadFullCourse');

    await expect(operation.run()).rejects.toThrow(
      'The course directory changed. Reload the page before saving.',
    );

    assert.equal(await fs.readFile(filePath, 'utf8'), originContents);
    assert.equal(await fs.readFile(newFilePath, 'utf8'), '<p>New directory content</p>');
    const job = await operation.result();
    assert.notInclude(job.output, 'Command:');
    expect(load).not.toHaveBeenCalled();
    assert.equal(classifyEditOutcome(job.data), 'save_failed');
  });

  it('reconciles remote title changes with full sync during push recovery', async () => {
    const remoteInfoPath = path.join(
      fixture.courseDevDir,
      'questions',
      util.QUESTION_ID,
      'info.json',
    );
    const info = await fs.readJson(remoteInfoPath);
    await fs.writeJson(remoteInfoPath, { ...info, title: 'Remote title' });
    await execa('git', ['add', remoteInfoPath], { cwd: fixture.courseDevDir });
    await execa('git', ['commit', '-m', 'Edit another question remotely'], {
      cwd: fixture.courseDevDir,
    });
    await execa('git', ['push'], { cwd: fixture.courseDevDir });
    const load = vi.spyOn(courseDB, 'loadFullCourse');
    const operation = await save();
    await operation.run();
    expect(load).toHaveBeenCalledOnce();
    assert.equal(
      (await selectQuestionByQid({ course_id: courseId, qid: util.QUESTION_ID })).title,
      'Remote title',
    );
    assert.equal(await fs.readFile(filePath, 'utf8'), '<p>Updated</p>');
    assert.equal(classifyEditOutcome((await operation.result()).data), 'success');
  });

  it('syncs the restored remote metadata when the second push fails', async () => {
    const remotePath = path.join(fixture.courseDevDir, 'questions', util.QUESTION_ID, 'info.json');
    const remoteInfo = await fs.readJson(remotePath);
    await fs.writeJson(remotePath, { ...remoteInfo, title: 'Remote title' });
    await execa('git', ['add', remotePath], { cwd: fixture.courseDevDir });
    await execa('git', ['commit', '-m', 'Remote metadata edit'], { cwd: fixture.courseDevDir });
    await execa('git', ['push'], { cwd: fixture.courseDevDir });
    const infoPath = path.join(path.dirname(filePath), 'info.json');
    const original = await fs.readJson(infoPath);
    const operation = await save(
      infoPath,
      JSON.stringify({ ...original, title: 'Unpublished title' }),
    );
    let installed = false;
    await expect(
      operation.run({
        beforeWrite: async (job) => {
          if (installed) return;
          installed = true;
          const exec = job.exec.bind(job);
          let pushes = 0;
          vi.spyOn(job, 'exec').mockImplementation(async (file, args, options) => {
            if (file === 'git' && args[0] === 'push' && ++pushes === 2) {
              throw new Error('Retry push failed');
            }
            return await exec(file, args, options);
          });
        },
      }),
    ).rejects.toThrow('Retry push failed');
    assert.equal((await fs.readJson(infoPath)).title, original.title);
    assert.equal((await selectQuestionByQid({ course_id: courseId, qid })).title, original.title);
    assert.equal(
      (await selectQuestionByQid({ course_id: courseId, qid: util.QUESTION_ID })).title,
      'Remote title',
    );
    assert.equal(
      (await selectCourseById(courseId)).commit_hash,
      await getCourseCommitHash(courseDir),
    );
  });

  it('checks pending sharing changes before pushing a reapplied content edit', async () => {
    await withConfig(
      { checkSharingOnSync: true, features: { 'question-sharing': true } },
      async () => {
        const courseInfoPath = path.join(courseDir, 'infoCourse.json');
        const courseInfo = await fs.readJson(courseInfoPath);
        await (
          await save(
            courseInfoPath,
            JSON.stringify({
              ...courseInfo,
              sharingSets: [{ name: 'shared', description: 'Shared questions' }],
            }),
          )
        ).run();
        const infoPath = path.join(path.dirname(filePath), 'info.json');
        const info = await fs.readJson(infoPath);
        await (await save(infoPath, JSON.stringify({ ...info, sharingSets: ['shared'] }))).run();
        const before = await selectCourseById(courseId);

        await execa('git', ['pull', '--ff-only'], { cwd: fixture.courseDevDir });
        const remoteInfo = path.join(fixture.courseDevDir, 'infoCourse.json');
        await fs.writeJson(remoteInfo, { ...courseInfo, sharingSets: [] });
        await execa('git', ['add', remoteInfo], { cwd: fixture.courseDevDir });
        await execa('git', ['commit', '-m', 'Remove a sharing set still in use'], {
          cwd: fixture.courseDevDir,
        });
        await execa('git', ['push'], { cwd: fixture.courseDevDir });
        const remoteRevision = await getCourseCommitHash(fixture.courseDevDir);

        const operation = await save();
        await expect(operation.run()).rejects.toThrow('Invalid sharing operation');
        assert.equal(classifyEditOutcome((await operation.result()).data), 'save_failed');
        assert.equal(await getCourseCommitHash(fixture.courseOriginDir), remoteRevision);
        assert.equal((await selectCourseById(courseId)).commit_hash, before.commit_hash);
        assert.equal(await fs.readFile(filePath, 'utf8'), originContents);
      },
    );
  });

  it('recovers both question chunks when another question is edited after an upload failure', async () => {
    config.chunksGenerator = true;
    const previousCommit = (await selectCourseById(courseId)).commit_hash;
    const upload = vi
      .spyOn(chunks, 'prepareQuestionContentChunks')
      .mockRejectedValueOnce(new Error('Upload failed'));
    const operation = await save();
    await expect(operation.run()).rejects.toThrow('Upload failed');
    assert.equal(classifyEditOutcome((await operation.result()).data), 'sync_failed');
    assert.equal((await selectCourseById(courseId)).commit_hash, previousCommit);
    const load = vi.spyOn(courseDB, 'loadFullCourse');
    const next = await save(
      path.join(courseDir, 'questions', util.QUESTION_ID, 'question.html'),
      '<p>Another question</p>',
    );
    await next.run();
    expect(load).not.toHaveBeenCalled();
    expect(upload).toHaveBeenCalledTimes(2);
    config.chunksConsumer = true;
    config.chunksConsumerDirectory = path.join(fixture.baseDir, 'runtime');
    for (const [questionQid, content] of [
      [qid, '<p>Updated</p>'],
      [util.QUESTION_ID, '<p>Another question</p>'],
    ]) {
      const question = await selectQuestionByQid({ course_id: courseId, qid: questionQid });
      await chunks.ensureChunksForCourseAsync(courseId, {
        type: 'question',
        questionId: question.id,
      });
      const runtime = chunks.getRuntimeDirectoryForCourse({ id: courseId, path: courseDir });
      assert.equal(
        await fs.readFile(path.join(runtime, 'questions', questionQid, 'question.html'), 'utf8'),
        content,
      );
    }
    assert.equal(
      (await selectCourseById(courseId)).commit_hash,
      await getCourseCommitHash(courseDir),
    );
  });

  it('uses full sync for incoming content changes during push recovery', async () => {
    const beforeChunks = await chunks.selectChunksForCourse(courseId);
    const remote = path.join(fixture.courseDevDir, 'questions', util.QUESTION_ID, 'question.html');
    await fs.writeFile(remote, '<p>Remote content</p>');
    await execa('git', ['add', remote], { cwd: fixture.courseDevDir });
    await execa('git', ['commit', '-m', 'Remote content edit'], { cwd: fixture.courseDevDir });
    await execa('git', ['push'], { cwd: fixture.courseDevDir });
    const load = vi.spyOn(courseDB, 'loadFullCourse');
    const upload = vi.spyOn(chunks, 'prepareQuestionContentChunks');
    const operation = await save();
    await operation.run();
    expect(load).toHaveBeenCalledOnce();
    expect(upload).not.toHaveBeenCalled();
    const afterChunks = await chunks.selectChunksForCourse(courseId);
    assert.lengthOf(afterChunks, beforeChunks.length);
    assert.lengthOf(
      afterChunks.filter(({ uuid }) => !beforeChunks.some((before) => before.uuid === uuid)),
      2,
    );
  });

  async function prepareSharedAssessment() {
    await features.enable('question-sharing');
    const sourceData = util.getCourseData();
    sourceData.courseInstances = {};
    sourceData.questions = {
      shared: {
        ...sourceData.questions[util.QUESTION_ID],
        uuid: randomUUID(),
        sharePublicly: true,
        preferences: { mode: { type: 'string', enum: ['a', 'b'], default: 'a' } },
      },
    };
    const sourceDir = path.join(fixture.baseDir, 'source');
    await util.writeCourseToDirectory(sourceData, sourceDir);
    const { courseId: sourceId } = await util.syncCourseData(sourceDir);
    await courseModel.updateCourseSharingName({ course_id: sourceId, sharing_name: 'source' });
    const assessmentPath = path.join(
      fixture.courseOriginDir,
      'courseInstances',
      util.COURSE_INSTANCE_ID,
      'assessments',
      util.ASSESSMENT_ID,
      'infoAssessment.json',
    );
    const assessment = await fs.readJson(assessmentPath);
    await fs.writeJson(assessmentPath, {
      ...assessment,
      zones: [
        {
          questions: [
            {
              points: 10,
              alternatives: [
                { id: util.QUESTION_ID },
                { id: '@source/shared', preferences: { mode: 'a' } },
              ],
            },
          ],
        },
      ],
    });
    await execa('git', ['add', '.'], { cwd: fixture.courseOriginDir });
    await execa('git', ['commit', '-m', 'Import shared question'], {
      cwd: fixture.courseOriginDir,
    });
    await sync();
    return { sourceData, sourceDir, sourceId };
  }

  it.each(['consume-public-questions', 'question-sharing'] as const)(
    'honors incoming %s on the first pull and respects database grants',
    async (feature) => {
      await withConfig({ devMode: true, checkSharingOnSync: true }, async () => {
        await prepareSharedAssessment();
        await features.delete('question-sharing');
        const assessmentErrors = async () =>
          (await util.dumpTableWithSchema('assessments', AssessmentSchema))[0].sync_errors;
        await sync();
        assert.include((await assessmentErrors())!, 'question sharing is not enabled');

        const infoPath = path.join(fixture.courseOriginDir, 'infoCourse.json');
        const info = await fs.readJson(infoPath);
        await fs.writeJson(infoPath, {
          ...info,
          options: { ...info.options, devModeFeatures: { [feature]: true } },
        });
        await execa('git', ['commit', '-am', 'Enable public question imports in development'], {
          cwd: fixture.courseOriginDir,
        });
        await sync();
        assert.isNull(await assessmentErrors());
        const course = await selectCourseById(courseId);
        assert.equal(
          course.sync_state?.fingerprint?.features[feature],
          feature === 'consume-public-questions',
        );

        await features.disable(feature, {
          institution_id: course.institution_id,
          course_id: courseId,
        });
        await sync();
        assert.include((await assessmentErrors())!, 'question sharing is not enabled');
      });
    },
  );

  it('revalidates incompatible shared preferences on pull with an empty diff and keeps partial saves scoped', async () => {
    await withConfig({ checkSharingOnSync: true }, async () => {
      const { sourceData, sourceDir } = await prepareSharedAssessment();
      const beforeCourse = await selectCourseById(courseId);
      const beforeAssessments = await util.dumpTableWithSchema('assessments', AssessmentSchema);
      sourceData.questions.shared.preferences = {
        mode: { type: 'string', enum: ['b'], default: 'b' },
      };
      await util.overwriteAndSyncCourseData(sourceData, sourceDir);
      assert.deepEqual(
        await util.dumpTableWithSchema('assessments', AssessmentSchema),
        beforeAssessments,
      );
      assert.deepEqual(await selectCourseById(courseId), beforeCourse);
      const load = vi.spyOn(courseDB, 'loadFullCourse');
      await (await save()).run();
      expect(load).not.toHaveBeenCalled();
      assert.deepEqual(
        await util.dumpTableWithSchema('assessments', AssessmentSchema),
        beforeAssessments,
      );
      const savedCommit = await getCourseCommitHash(fixture.courseOriginDir);
      assert.notEqual(savedCommit, beforeCourse.commit_hash);
      assert.equal((await selectCourseById(courseId)).commit_hash, savedCommit);
      await sync();
      expect(load).toHaveBeenCalledOnce();
      const errored = await util.dumpTableWithSchema('assessments', AssessmentSchema);
      assert.include(errored[0].sync_errors!, 'mode');
      assert.equal(await getCourseCommitHash(courseDir), savedCommit);
    });
  });

  it('uses full sync on pull and only rebuilds the changed question chunk', async () => {
    config.fileEditorUseGit = false;
    const beforeChunks = await chunks.selectChunksForCourse(courseId);
    await fs.writeFile(
      path.join(fixture.courseOriginDir, 'questions', qid, 'question.html'),
      '<p>Remote only</p>',
    );
    await execa('git', ['add', '.'], { cwd: fixture.courseOriginDir });
    await execa('git', ['commit', '-m', 'Remote edit'], { cwd: fixture.courseOriginDir });
    assert.equal(await fs.readFile(filePath, 'utf8'), originContents);
    const load = vi.spyOn(courseDB, 'loadFullCourse');
    const { jobPromise } = await pullAndUpdateCourse({
      course: await selectCourseById(courseId),
      userId: user.id,
      authnUserId: user.id,
    });
    await jobPromise;
    expect(load).toHaveBeenCalledOnce();
    assert.equal(
      (await selectCourseById(courseId)).commit_hash,
      await getCourseCommitHash(courseDir),
    );
    const afterChunks = await chunks.selectChunksForCourse(courseId);
    const question = await selectQuestionByQid({ course_id: courseId, qid });
    assert.deepEqual(
      afterChunks.filter((chunk) => chunk.question_id !== question.id),
      beforeChunks.filter((chunk) => chunk.question_id !== question.id),
    );
    assert.notEqual(
      afterChunks.find((chunk) => chunk.question_id === question.id)!.uuid,
      beforeChunks.find((chunk) => chunk.question_id === question.id)!.uuid,
    );
    config.chunksConsumer = true;
    config.chunksConsumerDirectory = path.join(fixture.baseDir, 'runtime');
    await chunks.ensureChunksForCourseAsync(courseId, {
      type: 'question',
      questionId: question.id,
    });
    const runtime = chunks.getRuntimeDirectoryForCourse({ id: courseId, path: courseDir });
    assert.equal(
      await fs.readFile(path.join(runtime, 'questions', qid, 'question.html'), 'utf8'),
      '<p>Remote only</p>',
    );
  });

  it('restores chunks from a local edit on pull and preserves them on the next clean pull', async () => {
    config.fileEditorUseGit = false;
    await features.disable('partial-course-sync');
    await (await save()).run();
    const question = await selectQuestionByQid({ course_id: courseId, qid });
    config.chunksConsumer = true;
    config.chunksConsumerDirectory = path.join(fixture.baseDir, 'runtime');
    const readPublished = async () => {
      await chunks.ensureChunksForCourseAsync(courseId, {
        type: 'question',
        questionId: question.id,
      });
      const runtime = chunks.getRuntimeDirectoryForCourse({ id: courseId, path: courseDir });
      return await fs.readFile(path.join(runtime, 'questions', qid, 'question.html'), 'utf8');
    };
    assert.equal(await readPublished(), '<p>Updated</p>');
    await sync();
    assert.equal(await readPublished(), originContents);
    const restored = await chunks.selectChunksForCourse(courseId);
    await sync();
    assert.deepEqual(await chunks.selectChunksForCourse(courseId), restored);
  });

  it.each(['upload', 'database'])(
    'preserves active chunk references and the processed commit on %s failure and recovers a reverted edit',
    async (failure) => {
      const beforeQuestion = await selectQuestionByQid({ course_id: courseId, qid });
      const beforeCourse = await selectCourseById(courseId);
      const beforeVersions = await selectQuestionVersions(beforeQuestion.id);
      const beforeChunks = await util.dumpTableWithSchema('chunks', ChunkSchema);
      const infoPath = path.join(path.dirname(filePath), 'info.json');
      const original = await fs.readFile(infoPath, 'utf8');
      const changed = JSON.stringify({
        ...JSON.parse(original),
        title: 'Changed title',
        singleVariant: true,
      });
      await withConfig(
        { externalGradingMaximumTimeout: config.externalGradingMaximumTimeout + 1 },
        async () => {
          const upload = vi.spyOn(chunks, 'prepareChunksForCourse');
          const publishState = courseModel.publishCourseSyncState;
          const publish = vi.spyOn(courseModel, 'publishCourseSyncState');
          if (failure === 'upload') upload.mockRejectedValueOnce(new Error('Upload failed'));
          if (failure === 'database') {
            publish.mockImplementation(async (...args) => {
              await publishState(...args);
              throw new Error('Database failed');
            });
          }
          const operation = await save(infoPath, changed);
          await expect(operation.run()).rejects.toThrow(
            failure === 'upload' ? 'Upload failed' : 'Database failed',
          );
          const afterQuestion = await selectQuestionByQid({ course_id: courseId, qid });
          assert.deepEqual(await util.dumpTableWithSchema('chunks', ChunkSchema), beforeChunks);
          assert.deepEqual(await selectQuestionVersions(beforeQuestion.id), beforeVersions);
          const afterCourse = await selectCourseById(courseId);
          assert.equal(afterCourse.commit_hash, beforeCourse.commit_hash);
          assert.notEqual(await getCourseCommitHash(courseDir), beforeCourse.commit_hash);
          assert.equal(afterQuestion.title, 'Changed title');
          assert.deepEqual(afterCourse.sync_state, {
            ...beforeCourse.sync_state!,
            incomplete: true,
          });
          publish.mockRestore();
        },
      );
      // A full pull must restore metadata even when the net Git diff is empty.
      const remoteGitOptions = { cwd: fixture.courseOriginDir };
      await execa('git', ['revert', '--no-edit', 'HEAD'], remoteGitOptions);
      const currentHash = await getCourseCommitHash(fixture.courseOriginDir);
      assert.notEqual(currentHash, beforeCourse.commit_hash);
      const { stdout: diff } = await execa(
        'git',
        ['diff', '--name-only', beforeCourse.commit_hash!, currentHash],
        remoteGitOptions,
      );
      assert.equal(diff, '');

      const load = vi.spyOn(courseDB, 'loadFullCourse');
      await sync();
      expect(load).toHaveBeenCalledOnce();
      assert.deepEqual(await selectQuestionByQid({ course_id: courseId, qid }), beforeQuestion);
      const afterCourse = await selectCourseById(courseId);
      assert.equal(afterCourse.commit_hash, currentHash);
      assert.deepEqual(afterCourse.sync_state, beforeCourse.sync_state);
    },
  );
});
