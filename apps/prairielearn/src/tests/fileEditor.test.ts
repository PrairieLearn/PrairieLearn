import { readFileSync } from 'node:fs';
import http from 'node:http';
import nodeUrl from 'node:url';
import * as path from 'path';

import * as cheerio from 'cheerio';
import { type Element } from 'domhandler';
import { execa } from 'execa';
import fs from 'fs-extra';
import { afterAll, assert, beforeAll, describe, expect, it, vi } from 'vitest';

import type { ReviewSnapshot } from '@prairielearn/course-agent-types';
import { withoutLogging } from '@prairielearn/logger';
import * as sqldb from '@prairielearn/postgres';

import { createReviewEditor, getReviewJobResult } from '../ee/lib/course-agent/apply-changes.js';
import type { DownloadedReview } from '../ee/lib/course-agent/client.js';
import { checkReviewConflicts } from '../ee/lib/course-agent/review-conflicts.js';
import { b64EncodeUnicode } from '../lib/base64-util.js';
import { config } from '../lib/config.js';
import { JobSequenceSchema } from '../lib/db-types.js';
import { FileUploadEditor, classifyEditOutcome } from '../lib/editors.js';
import { EXAMPLE_COURSE_PATH } from '../lib/paths.js';
import { getJobSequence } from '../lib/server-jobs.js';
import { encodePath } from '../lib/uri-util.js';
import { getCourseCommitHash, selectCourseById } from '../models/course.js';
import { selectUserById } from '../models/user.js';

import {
  type CourseRepoFixture,
  createCourseRepoFixture,
  updateCourseRepository,
} from './helperCourse.js';
import * as helperServer from './helperServer.js';
import { withConfig } from './utils/config.js';

const sql = sqldb.loadSqlEquiv(import.meta.url);

const locals: Record<string, any> = {};
let page: string;
let elemList: cheerio.Cheerio<Element>;

// Uses course within tests/testFileEditor
const courseTemplateDir = path.join(import.meta.dirname, 'testFileEditor', 'courseTemplate');

let courseRepo: CourseRepoFixture;

const courseInstancePath = path.join('courseInstances', 'Fa18');
const assessmentPath = path.join(courseInstancePath, 'assessments', 'HW1');
const infoCoursePath = 'infoCourse.json';
const infoCourseInstancePath = path.join(courseInstancePath, 'infoCourseInstance.json');
const infoAssessmentPath = path.join(assessmentPath, 'infoAssessment.json');
const questionPath = path.join('questions', 'test', 'question');
const questionJsonPath = path.join(questionPath, 'info.json');
const questionHtmlPath = path.join(questionPath, 'question.html');
const questionPythonPath = path.join(questionPath, 'server.py');

const infoCourseJsonA = JSON.parse(
  readFileSync(path.join(courseTemplateDir, infoCoursePath), 'utf-8'),
);
const infoCourseJsonB = JSON.parse(
  readFileSync(path.join(courseTemplateDir, infoCoursePath), 'utf-8'),
);
infoCourseJsonB.title = 'Test Course (Renamed)';
const infoCourseJsonC = JSON.parse(
  readFileSync(path.join(courseTemplateDir, infoCoursePath), 'utf-8'),
);
infoCourseJsonC.title = 'Test Course (Renamed Yet Again)';

const infoCourseInstanceJsonA = JSON.parse(
  readFileSync(path.join(courseTemplateDir, infoCourseInstancePath), 'utf-8'),
);
const infoCourseInstanceJsonB = JSON.parse(
  readFileSync(path.join(courseTemplateDir, infoCourseInstancePath), 'utf-8'),
);
infoCourseInstanceJsonB.longName = 'Fall 2019';
const infoCourseInstanceJsonC = JSON.parse(
  readFileSync(path.join(courseTemplateDir, infoCourseInstancePath), 'utf-8'),
);
infoCourseInstanceJsonC.longName = 'Spring 2020';

const infoAssessmentJsonA = JSON.parse(
  readFileSync(path.join(courseTemplateDir, infoAssessmentPath), 'utf-8'),
);
const infoAssessmentJsonB = JSON.parse(
  readFileSync(path.join(courseTemplateDir, infoAssessmentPath), 'utf-8'),
);
infoAssessmentJsonB.title = 'Homework for file editor test (Renamed)';
const infoAssessmentJsonC = JSON.parse(
  readFileSync(path.join(courseTemplateDir, infoAssessmentPath), 'utf-8'),
);
infoAssessmentJsonC.title = 'Homework for file editor test (Renamed Yet Again)';

const questionJsonA = JSON.parse(
  readFileSync(path.join(courseTemplateDir, questionJsonPath), 'utf-8'),
);
const questionJsonB = JSON.parse(
  readFileSync(path.join(courseTemplateDir, questionJsonPath), 'utf-8'),
);
questionJsonB.title = 'Test question (Renamed)';
const questionJsonC = JSON.parse(
  readFileSync(path.join(courseTemplateDir, questionJsonPath), 'utf-8'),
);
questionJsonC.title = 'Test question (Renamed Yet Again)';

const questionHtmlA = readFileSync(path.join(courseTemplateDir, questionHtmlPath), 'utf-8');
const questionHtmlB = questionHtmlA + '\nAnother line of text.\n\n';
const questionHtmlC = questionHtmlB + '\nYet another line of text.\n\n';

const questionPythonA = readFileSync(path.join(courseTemplateDir, questionPythonPath), 'utf-8');
const questionPythonB = questionPythonA + '\n# Comment.\n\n';
const questionPythonC = questionPythonB + '\n# Another comment.\n\n';

const siteUrl = 'http://localhost:' + config.serverPort;
const baseUrl = siteUrl + '/pl';
const courseAdminUrl = baseUrl + '/course/1/course_admin';
const courseAdminSettingsUrl = courseAdminUrl + '/settings';
const courseAdminEditUrl = courseAdminUrl + `/file_edit/${encodePath(infoCoursePath)}`;
const courseInstanceUrl = baseUrl + '/course_instance/1/instructor';
const courseInstanceCourseAdminUrl = courseInstanceUrl + '/course_admin';
const courseInstanceCourseAdminSettingsUrl = courseInstanceCourseAdminUrl + '/settings';
const courseInstanceCourseAdminEditUrl =
  courseInstanceCourseAdminUrl + `/file_edit/${encodePath(infoCoursePath)}`;
const courseInstanceInstanceAdminUrl = courseInstanceUrl + '/instance_admin';
const courseInstanceInstanceAdminEditUrl =
  courseInstanceInstanceAdminUrl + `/file_edit/${encodePath(infoCourseInstancePath)}`;
const assessmentUrl = courseInstanceUrl + '/assessment/1';
const assessmentEditUrl = assessmentUrl + `/file_edit/${encodePath(infoAssessmentPath)}`;
const courseInstanceQuestionUrl = courseInstanceUrl + '/question/1';
const courseInstanceQuestionJsonEditUrl =
  courseInstanceUrl + `/question/1/file_edit/${encodePath(questionJsonPath)}`;
const courseInstanceQuestionHtmlEditUrl =
  courseInstanceUrl + `/question/1/file_edit/${encodePath(questionHtmlPath)}`;
const courseInstanceQuestionPythonEditUrl =
  courseInstanceUrl + `/question/1/file_edit/${encodePath(questionPythonPath)}`;
const badPathUrl = assessmentUrl + '/file_edit/' + encodePath('../PrairieLearn/config.json');
const gitPathUrl = courseAdminUrl + '/file_edit/' + encodePath('.git/HEAD');
const badExampleCoursePathUrl = courseAdminUrl + '/file_edit/' + encodePath('infoCourse.json');

const findEditUrlData = [
  {
    name: 'course admin via course instance',
    selector: '[data-testid="edit-course-configuration-link"]',
    url: courseInstanceCourseAdminSettingsUrl,
    expectedEditUrl: courseInstanceCourseAdminEditUrl,
  },
  {
    name: 'course admin',
    selector: '[data-testid="edit-course-configuration-link"]',
    url: courseAdminSettingsUrl,
    expectedEditUrl: courseAdminEditUrl,
  },
];

const verifyEditData = [
  {
    isJson: true,
    url: courseAdminEditUrl,
    path: infoCoursePath,
    contentsA: jsonToContents(infoCourseJsonA),
    contentsB: jsonToContents(infoCourseJsonB),
    contentsC: jsonToContents(infoCourseJsonC),
    contentsX: 'garbage',
  },
  {
    isJson: true,
    url: courseInstanceInstanceAdminEditUrl,
    path: infoCourseInstancePath,
    contentsA: jsonToContents(infoCourseInstanceJsonA),
    contentsB: jsonToContents(infoCourseInstanceJsonB),
    contentsC: jsonToContents(infoCourseInstanceJsonC),
    contentsX: 'garbage',
  },
  {
    isJson: true,
    url: assessmentEditUrl,
    path: infoAssessmentPath,
    contentsA: jsonToContents(infoAssessmentJsonA),
    contentsB: jsonToContents(infoAssessmentJsonB),
    contentsC: jsonToContents(infoAssessmentJsonC),
    contentsX: 'garbage',
  },
  {
    isJson: true,
    url: courseInstanceQuestionJsonEditUrl,
    path: questionJsonPath,
    contentsA: jsonToContents(questionJsonA),
    contentsB: jsonToContents(questionJsonB),
    contentsC: jsonToContents(questionJsonC),
    contentsX: 'garbage',
  },
  {
    isJson: false,
    url: courseInstanceQuestionHtmlEditUrl,
    path: questionHtmlPath,
    contentsA: questionHtmlA,
    contentsB: questionHtmlB,
    contentsC: questionHtmlC,
    contentsX: 'garbage',
  },
  {
    isJson: false,
    url: courseInstanceQuestionPythonEditUrl,
    path: questionPythonPath,
    contentsA: questionPythonA,
    contentsB: questionPythonB,
    contentsC: questionPythonC,
    contentsX: 'garbage',
  },
];

const verifyFileData = [
  {
    title: 'question',
    url: courseInstanceQuestionUrl + '/file_view',
    path: questionPath,
    clientFilesDir: 'clientFilesQuestion',
    testFilesDir: 'tests',
  },
  {
    title: 'assessment',
    url: assessmentUrl + '/file_view',
    path: assessmentPath,
    clientFilesDir: 'clientFilesAssessment',
  },
  {
    title: 'course instance',
    url: courseInstanceInstanceAdminUrl + '/file_view',
    path: courseInstancePath,
    clientFilesDir: 'clientFilesCourseInstance',
  },
  {
    title: 'course (through course instance)',
    url: courseInstanceCourseAdminUrl + '/file_view',
    path: '',
    clientFilesDir: 'clientFilesCourse',
    serverFilesDir: 'serverFilesCourse',
  },
  {
    title: 'course',
    url: courseAdminUrl + '/file_view',
    path: '',
    clientFilesDir: 'clientFilesCourse',
    serverFilesDir: 'serverFilesCourse',
  },
];

function downloadedReview(
  snapshot: ReviewSnapshot,
  contents: Map<string, Buffer>,
): DownloadedReview {
  return {
    snapshot,
    async *read(file) {
      yield contents.get(file)!;
    },
    close: async () => {},
  };
}

describe('test file editor', { timeout: 20_000 }, function () {
  describe('not the test course', function () {
    beforeAll(async () => {
      courseRepo = await createCourseRepoFixture(courseTemplateDir);
      await helperServer.before(courseRepo.courseLiveDir)();
      await updateCourseRepository({ courseId: '1', repository: courseRepo.courseOriginDir });
    });
    afterAll(helperServer.after);

    it('serves linked course assets but rejects Git metadata and files outside the checkout', async () => {
      const dir = path.join(courseRepo.courseLiveDir, 'clientFilesCourse', 'links');
      const shared = path.join(courseRepo.courseLiveDir, 'serverFilesCourse', 'datasets');
      await fs.ensureDir(dir);
      await fs.ensureDir(shared);
      try {
        await fs.writeFile(path.join(shared, 'data.txt'), 'Dataset');
        await fs.outputFile(path.join(dir, 'site', 'index.html'), '<h1>Index</h1>');
        await fs.symlink('../../serverFilesCourse/datasets/data.txt', path.join(dir, 'alias.txt'));
        await fs.symlink('../../serverFilesCourse/datasets', path.join(dir, 'shared'));
        await fs.symlink('../../.git/config', path.join(dir, 'config'));
        await fs.symlink(
          path.join(courseRepo.courseOriginDir, 'infoCourse.json'),
          path.join(dir, 'outside'),
        );
        const url = `${baseUrl}/course/1/clientFilesCourse/links`;
        for (const filename of ['alias.txt', 'shared/data.txt']) {
          const response = await fetch(`${url}/${filename}`);
          assert.equal(response.status, 200);
          assert.equal(await response.text(), 'Dataset');
        }
        const indexResponse = await fetch(`${url}/site/`);
        assert.equal(indexResponse.status, 200);
        assert.equal(await indexResponse.text(), '<h1>Index</h1>');
        assert.equal((await fetch(`${url}/config`)).status, 404);
        assert.equal((await fetch(`${url}/outside`)).status, 404);
      } finally {
        await fs.remove(dir);
        await fs.remove(shared);
      }
    });

    it('preserves concurrent edits and the other proposed files in a Git review', async () => {
      const course = await selectCourseById('1');
      const user = await selectUserById('1');
      const original = await fs.readFile(path.join(course.path, questionHtmlPath));
      const proposed = Buffer.concat([original, Buffer.from('\nAgent change\n')]);
      const concurrent = Buffer.concat([original, Buffer.from('\nInstructor change\n')]);
      const addition = 'clientFilesCourse/review-addition.txt';
      const { stdout: baseCommit } = await execa('git', ['rev-parse', 'HEAD'], {
        cwd: course.path,
      });
      const snapshot: Extract<ReviewSnapshot, { type: 'github' }> = {
        type: 'github',
        repository: 'PrairieLearn/course',
        branch: 'master',
        baseCommit,
        additions: [
          { path: addition, size: 8 },
          { path: questionHtmlPath, size: proposed.length },
        ],
        deletions: [],
      };
      const contents = new Map([
        [addition, Buffer.from('New file')],
        [questionHtmlPath, proposed],
      ]);
      // Leave PL's checkout stale so the conflict is discovered on push retry.
      await fs.writeFile(path.join(courseRepo.courseOriginDir, questionHtmlPath), concurrent);
      await execa('git', ['add', questionHtmlPath], { cwd: courseRepo.courseOriginDir });
      await execa('git', ['commit', '-m', 'Concurrent instructor edit'], {
        cwd: courseRepo.courseOriginDir,
      });
      try {
        await withConfig({ fileEditorUseGit: true }, async () => {
          const editor = await createReviewEditor(
            { course, user, authz_data: { has_course_permission_edit: true, authn_user: user } },
            downloadedReview(snapshot, contents),
          );
          const job = await editor.prepareServerJob();
          await expect(
            withoutLogging(() =>
              editor.executeWithServerJob(job, {
                beforeWrite: (job) => checkReviewConflicts(course, snapshot, job),
              }),
            ),
          ).rejects.toThrow('Course files changed since this proposal');
          assert.deepEqual(await fs.readFile(path.join(course.path, questionHtmlPath)), concurrent);
          assert.isFalse(await fs.pathExists(path.join(course.path, addition)));
          const sequence = await getJobSequence(job.jobSequenceId, course.id);
          assert.deepEqual(getReviewJobResult(sequence, 'github').publication, {
            status: 'conflict',
            paths: [questionHtmlPath],
          });
          assert.deepEqual(
            await fs.readFile(path.join(courseRepo.courseOriginDir, questionHtmlPath)),
            concurrent,
          );
        });
      } finally {
        await fs.writeFile(path.join(courseRepo.courseOriginDir, questionHtmlPath), original);
        await execa('git', ['add', questionHtmlPath], { cwd: courseRepo.courseOriginDir });
        await execa('git', ['commit', '-m', 'Restore fixture'], {
          cwd: courseRepo.courseOriginDir,
        });
        await execa('git', ['fetch'], { cwd: course.path });
        await execa('git', ['reset', '--hard', 'origin/master'], { cwd: course.path });
      }
    });

    it('publishes a Git review that deletes more files than fit in command arguments', async () => {
      const course = await selectCourseById('1');
      const user = await selectUserById('1');
      // About 2.4 MB of paths, more than Linux and macOS allow in a command's arguments.
      const directory = path.join(
        'clientFilesCourse',
        ...Array.from({ length: 4 }, (_, index) => `${index}`.repeat(200)),
      );
      const paths = Array.from({ length: 3000 }, (_, index) => path.join(directory, `${index}.js`));
      await fs.mkdirs(path.join(courseRepo.courseOriginDir, directory));
      for (const file of paths) {
        await fs.writeFile(path.join(courseRepo.courseOriginDir, file), '');
      }
      await execa('git', ['add', 'clientFilesCourse'], { cwd: courseRepo.courseOriginDir });
      await execa('git', ['commit', '-m', 'Vendored files'], { cwd: courseRepo.courseOriginDir });
      await execa('git', ['fetch'], { cwd: course.path });
      await execa('git', ['reset', '--hard', 'origin/master'], { cwd: course.path });
      const { stdout: baseCommit } = await execa('git', ['rev-parse', 'HEAD'], {
        cwd: course.path,
      });
      const snapshot: Extract<ReviewSnapshot, { type: 'github' }> = {
        type: 'github',
        repository: 'PrairieLearn/course',
        branch: 'master',
        baseCommit,
        additions: [{ path: 'clientFilesCourse/kept.txt', size: 4 }],
        deletions: paths.map((file) => ({ path: file })),
      };
      await withConfig({ fileEditorUseGit: true }, async () => {
        const editor = await createReviewEditor(
          { course, user, authz_data: { has_course_permission_edit: true, authn_user: user } },
          downloadedReview(
            snapshot,
            new Map([['clientFilesCourse/kept.txt', Buffer.from('Kept')]]),
          ),
        );
        const job = await editor.prepareServerJob();
        await editor.executeWithServerJob(job, {
          beforeWrite: (job) => checkReviewConflicts(course, snapshot, job),
        });
        const { jobs } = await getJobSequence(job.jobSequenceId, course.id);
        assert.notInclude(jobs[0].output, 'delete mode');
      });
      const { stdout: published } = await execa(
        'git',
        ['ls-tree', '--name-only', 'HEAD', '--', 'clientFilesCourse/'],
        { cwd: courseRepo.courseOriginDir },
      );
      assert.equal(published, 'clientFilesCourse/kept.txt');
    });

    it('publishes a Git review that deletes symlinks, after its first push fails', async () => {
      const course = await selectCourseById('1');
      const user = await selectUserById('1');
      const directory = 'clientFilesCourse/symlinks';
      const remote = courseRepo.courseOriginDir;
      const commit = async (message: string) => {
        await execa('git', ['add', '.'], { cwd: remote });
        await execa('git', ['commit', '-m', message], { cwd: remote });
      };
      await fs.outputFile(path.join(remote, directory, 'shared/data.txt'), 'Data');
      await fs.outputFile(path.join(remote, directory, 'run.sh'), 'old', { mode: 0o755 });
      await fs.symlink('shared/data.txt', path.join(remote, directory, 'file-link'));
      await fs.symlink('shared', path.join(remote, directory, 'directory-link'));
      await fs.symlink('shared', path.join(remote, directory, 'copied-link'));
      await commit('Add symlinks');
      await execa('git', ['fetch'], { cwd: course.path });
      const { stdout: baseCommit } = await execa('git', ['rev-parse', 'HEAD'], { cwd: remote });
      const contents: Record<string, string> = {
        [`${directory}/run.sh`]: 'new',
        // A real copy of the directory replaces the symlink to it.
        [`${directory}/copied-link/data.txt`]: 'Copy',
      };
      const snapshot: Extract<ReviewSnapshot, { type: 'github' }> = {
        type: 'github',
        repository: 'PrairieLearn/course',
        branch: 'master',
        baseCommit,
        additions: Object.entries(contents).map(([file, data]) => ({
          path: file,
          size: data.length,
        })),
        deletions: ['file-link', 'directory-link', 'copied-link'].map((name) => ({
          path: `${directory}/${name}`,
        })),
      };
      // PL has not fetched this commit, so its first push is rejected.
      await fs.appendFile(path.join(remote, 'README.md'), '\nConcurrent edit\n');
      await commit('Concurrent edit');
      await withConfig({ fileEditorUseGit: true }, async () => {
        const editor = await createReviewEditor(
          { course, user, authz_data: { has_course_permission_edit: true, authn_user: user } },
          downloadedReview(
            snapshot,
            new Map(Object.entries(contents).map(([file, data]) => [file, Buffer.from(data)])),
          ),
        );
        const job = await editor.prepareServerJob();
        await editor.executeWithServerJob(job, {
          beforeWrite: (job) => checkReviewConflicts(course, snapshot, job),
        });
        const { jobs } = await getJobSequence(job.jobSequenceId, course.id);
        assert.include(jobs[0].output, 'Push could not be confirmed');
      });
      const { stdout: published } = await execa(
        'git',
        ['ls-tree', '-r', '--format=%(objectmode) %(path)', 'HEAD', '--', directory],
        { cwd: remote },
      );
      assert.deepEqual(published.split('\n'), [
        `100644 ${directory}/copied-link/data.txt`,
        `100755 ${directory}/run.sh`,
        `100644 ${directory}/shared/data.txt`,
      ]);
      for (const [file, data] of Object.entries({
        ...contents,
        [`${directory}/shared/data.txt`]: 'Data',
      })) {
        assert.equal(await fs.readFile(path.join(course.path, file), 'utf8'), data);
        const { stdout } = await execa('git', ['show', `HEAD:${file}`], { cwd: remote });
        assert.equal(stdout, data);
      }
    });

    it('saves a Git review whose base is newer than the PL checkout', async () => {
      const course = await selectCourseById('1');
      const user = await selectUserById('1');
      const original = await fs.readFile(path.join(course.path, questionHtmlPath));
      const upstream = Buffer.concat([original, Buffer.from('\nInstructor change\n')]);
      const proposed = Buffer.concat([upstream, Buffer.from('\nAgent change\n')]);
      // The agent starts from a GitHub commit that PL has not fetched yet.
      await fs.writeFile(path.join(courseRepo.courseOriginDir, questionHtmlPath), upstream);
      await execa('git', ['add', questionHtmlPath], { cwd: courseRepo.courseOriginDir });
      await execa('git', ['commit', '-m', 'Instructor edit on GitHub'], {
        cwd: courseRepo.courseOriginDir,
      });
      const { stdout: baseCommit } = await execa('git', ['rev-parse', 'HEAD'], {
        cwd: courseRepo.courseOriginDir,
      });
      const snapshot: Extract<ReviewSnapshot, { type: 'github' }> = {
        type: 'github',
        repository: 'PrairieLearn/course',
        branch: 'master',
        baseCommit,
        additions: [{ path: questionHtmlPath, size: proposed.length }],
        deletions: [],
      };
      try {
        await withConfig({ fileEditorUseGit: true }, async () => {
          const editor = await createReviewEditor(
            { course, user, authz_data: { has_course_permission_edit: true, authn_user: user } },
            downloadedReview(snapshot, new Map([[questionHtmlPath, proposed]])),
          );
          const job = await editor.prepareServerJob();
          await editor.executeWithServerJob(job, {
            beforeWrite: (job) => checkReviewConflicts(course, snapshot, job),
          });
          const sequence = await getJobSequence(job.jobSequenceId, course.id);
          assert.deepEqual(getReviewJobResult(sequence, 'github').publication, {
            status: 'published',
          });
          const { stdout } = await execa('git', ['show', `HEAD:${questionHtmlPath}`], {
            cwd: courseRepo.courseOriginDir,
            stripFinalNewline: false,
          });
          assert.equal(stdout, proposed.toString());
        });
      } finally {
        await fs.writeFile(path.join(courseRepo.courseOriginDir, questionHtmlPath), original);
        await execa('git', ['add', questionHtmlPath], { cwd: courseRepo.courseOriginDir });
        await execa('git', ['commit', '-m', 'Restore fixture'], {
          cwd: courseRepo.courseOriginDir,
        });
        await execa('git', ['fetch'], { cwd: course.path });
        await execa('git', ['reset', '--hard', 'origin/master'], { cwd: course.path });
      }
    });

    describe('the locals object', function () {
      it('should be cleared', function () {
        for (const prop in locals) {
          delete locals[prop];
        }
      });
    });

    describe('verify existence of edit links', function () {
      findEditUrlData.forEach((element) => {
        findEditUrl(element.name, element.selector, element.url, element.expectedEditUrl);
      });
    });

    describe('verify edits', function () {
      verifyEditData.forEach((element) => {
        doEdits(element);
      });
    });

    describe('hadJsonErrors warning when another file has errors', function () {
      // Break the question JSON by committing garbage directly in the live repo
      // and pushing it to origin. The push is necessary because in git mode, the
      // editor resets to origin before syncing, which would discard a local-only
      // commit. Then save a valid edit to question.html. The sync will complete
      // with hadJsonErrors (because of the broken question JSON), but
      // question.html is not a JSON entity file, so fileMetadata.syncErrors will
      // be null. The alert should be a warning, not an error.
      writeAndCommitFileInLive(questionJsonPath, 'garbage');
      pushFromLive();

      editGet(courseInstanceQuestionHtmlEditUrl, false, false);
      editPost('save_and_sync', questionHtmlC, courseInstanceQuestionHtmlEditUrl, true, false);
      waitForJobSequence(locals, 'Error');

      verifyAlert('alert-warning', 'Other files in this course have sync errors');

      // Cleanup: fix the broken question JSON through the editor.
      editGet(courseInstanceQuestionJsonEditUrl, false, false);
      editPost(
        'save_and_sync',
        jsonToContents(questionJsonA),
        courseInstanceQuestionJsonEditUrl,
        true,
        false,
      );
      waitForJobSequence(locals, 'Success');
    });

    describe('disallow edits outside course directory', function () {
      badGet(badPathUrl, 500, false);
    });

    describe('disallow edits in .git directory', function () {
      badGet(gitPathUrl, 500, false);
    });

    describe('validate metadata uploads', () => {
      it('rejects a PDF uploaded to replace infoAssessment.json', async () => {
        const metadataPath = path.join(courseRepo.courseLiveDir, infoAssessmentPath);
        const originalContents = await fs.readFile(metadataPath);
        const res = await uploadFiles({
          url: assessmentUrl + '/file_view',
          filePath: infoAssessmentPath,
          files: [{ filename: 'syllabus.pdf', contents: Buffer.from('%PDF-1.7\n') }],
        });

        assert.equal(res.status, 400);
        assert.include(await res.text(), 'must contain a valid UTF-8 JSON object');
        assert.isTrue((await fs.readFile(metadataPath)).equals(originalContents));
      });

      it.each([
        ['malformed JSON', Buffer.from('{')],
        ['JSON array', Buffer.from('[]')],
        ['invalid UTF-8', Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d])],
      ])('rejects %s before writing any files', async (_description, contents) => {
        const metadataPath = path.join(courseRepo.courseLiveDir, infoAssessmentPath);
        const originalContents = await fs.readFile(metadataPath);
        const ordinaryPath = path.join(courseRepo.courseLiveDir, assessmentPath, 'ordinary.txt');
        const res = await uploadFiles({
          url: assessmentUrl + '/file_view',
          workingPath: path.join(courseRepo.courseLiveDir, assessmentPath),
          files: [
            { filename: 'ordinary.txt', contents: Buffer.from('ordinary file') },
            { filename: 'infoAssessment.json', contents },
          ],
        });

        assert.equal(res.status, 400);
        assert.include(await res.text(), 'must contain a valid UTF-8 JSON object');
        assert.isFalse(await fs.pathExists(ordinaryPath));
        assert.isTrue((await fs.readFile(metadataPath)).equals(originalContents));
      });

      it('accepts a valid metadata replacement', async () => {
        const absolutePath = path.join(courseRepo.courseLiveDir, infoAssessmentPath);
        const contents = Buffer.from((await fs.readFile(absolutePath, 'utf8')) + '\n');
        const res = await uploadFiles({
          url: assessmentUrl + '/file_view',
          filePath: infoAssessmentPath,
          files: [{ filename: 'replacement.json', contents }],
        });

        assert.isTrue(res.ok);
        assert.isTrue((await fs.readFile(absolutePath)).equals(contents));
      });

      it('allows ordinary JSON assets, including ones named info.json', async () => {
        const workingPath = path.join(
          courseRepo.courseLiveDir,
          questionPath,
          'clientFilesQuestion',
        );
        const files = [
          { filename: 'arbitrary.json', contents: Buffer.from('not JSON') },
          { filename: 'info.json', contents: Buffer.from('[]') },
        ];
        const res = await uploadFiles({
          url: courseInstanceQuestionUrl + '/file_view',
          workingPath,
          files,
        });

        assert.isTrue(res.ok);
        for (const file of files) {
          assert.isTrue(
            (await fs.readFile(path.join(workingPath, file.filename))).equals(file.contents),
          );
        }
      });
    });

    describe('verify file handlers', function () {
      verifyFileData.forEach((element) => {
        doFiles(element);
      });
    });

    it.each([
      {
        scenario: 'the push and fetch could not confirm publication',
        published: false,
        retry: false,
      },
      { scenario: 'the first push reached the remote', published: true, retry: false },
      { scenario: 'the retry reached the remote', published: true, retry: true },
    ])('handles a lost push response when $scenario', async ({ published, retry }) => {
      await withConfig({ fileEditorUseGit: true }, async () => {
        const course = await selectCourseById('1');
        const user = await selectUserById('1');
        if (retry) {
          const remote = courseRepo.courseOriginDir;
          await fs.appendFile(path.join(remote, 'README.md'), '\nConcurrent edit\n');
          await execa('git', ['add', 'README.md'], { cwd: remote });
          await execa('git', ['commit', '-m', 'Concurrent remote edit'], { cwd: remote });
        }
        const previousRevision = await getCourseCommitHash(courseRepo.courseOriginDir);
        const filename = path.join(
          'clientFilesCourse',
          retry ? 'retry-publication-check.txt' : 'publication-check.txt',
        );
        const contents = Buffer.from('Edit submitted by the file editor');
        const editor = new FileUploadEditor({
          locals: {
            course,
            user,
            authz_data: { has_course_permission_edit: true, authn_user: user },
          },
          container: {
            rootPath: course.path,
            invalidRootPaths: [path.join(course.path, '.git')],
          },
          files: { [path.join(course.path, filename)]: contents },
        });
        const job = await editor.prepareServerJob();
        let pushes = 0;
        let intercepted = false;
        const save = withoutLogging(() =>
          editor.executeWithServerJob(job, {
            beforeWrite: async (job) => {
              if (intercepted) return;
              intercepted = true;
              const exec = job.exec.bind(job);
              vi.spyOn(job, 'exec').mockImplementation(async (file, args, options) => {
                if (file === 'git' && args[0] === 'push' && ++pushes === (retry ? 2 : 1)) {
                  if (published) await exec(file, args, options);
                  throw new Error('Push response lost');
                }
                if (!published && file === 'git' && args[0] === 'fetch') {
                  throw new Error('Fetch timed out');
                }
                return await exec(file, args, options);
              });
            },
          }),
        );

        const result = await save.then(() => 'saved', String);
        assert.equal(result, published ? 'saved' : 'Error: Fetch timed out');

        const sequence = await getJobSequence(job.jobSequenceId, course.id);
        assert.equal(pushes, retry ? 2 : 1);
        assert.equal(
          classifyEditOutcome(sequence.jobs[0].data),
          published ? 'success' : 'save_failed',
        );
        const remoteRevision = await getCourseCommitHash(courseRepo.courseOriginDir);
        const processedRevision = (await selectCourseById(course.id)).commit_hash;
        if (published) {
          assert.notEqual(remoteRevision, previousRevision);
          assert.equal(processedRevision, remoteRevision);
          assert.deepEqual(
            await fs.readFile(path.join(courseRepo.courseOriginDir, filename)),
            contents,
          );
        } else {
          assert.isUndefined(sequence.jobs[0].data.syncAttempted);
          assert.equal(remoteRevision, previousRevision);
          assert.equal(processedRevision, course.commit_hash);
          assert.equal(await getCourseCommitHash(course.path), previousRevision);
          assert.isFalse(await fs.pathExists(path.join(course.path, filename)));
        }
      });
    });
  });

  describe('the exampleCourse', function () {
    beforeAll(helperServer.before(EXAMPLE_COURSE_PATH));

    afterAll(helperServer.after);

    describe('disallow edits inside exampleCourse', function () {
      badGet(badExampleCoursePathUrl, 403, true);
    });
  });
});

function badGet(url: string, expected_status: number, should_parse: boolean) {
  describe('GET to edit url with bad path', function () {
    it(`should load with status ${expected_status}`, async () => {
      // `fetch()` pre-normalizes the URL, which means we can't use it to test
      // path traversal attacks. In this specific case, we'll use `http.request()`
      // directly to avoid this normalization.
      await withoutLogging(async () => {
        const res = await new Promise<{ status: number; text: () => Promise<string> }>(
          (resolve, reject) => {
            // We deliberately use the deprecated `node:url#parse()` instead of
            // `new URL()` to avoid path normalization.
            // oxlint-disable-next-line typescript/no-deprecated
            const parsedUrl = nodeUrl.parse(url);
            const req = http.request(
              {
                hostname: 'localhost',
                port: config.serverPort,
                path: parsedUrl.path,
                method: 'GET',
              },
              (res) => {
                let data = '';

                res.on('data', (chunk) => {
                  data += chunk;
                });

                res.on('end', () => {
                  resolve({
                    status: res.statusCode ?? 500,
                    text: () => Promise.resolve(data),
                  });
                });
              },
            );

            req.on('error', (err) => {
              reject(err);
            });

            req.end();
          },
        );

        assert.equal(res.status, expected_status);
        page = await res.text();
      });
    });
    if (should_parse) {
      it('should parse', function () {
        locals.$ = cheerio.load(page);
      });
      it('should not have an editor-form', function () {
        elemList = locals.$('form[name="editor-form"]');
        assert.lengthOf(elemList, 0);
      });
    }
  });
}

function editPost(
  action: string,
  fileEditContents: string,
  url: string,
  expectedToFindResults: boolean,
  expectedToFindChoice: boolean,
) {
  describe(`POST to edit url with action ${action}`, function () {
    it('should load successfully', async () => {
      const res = await fetch(url, {
        method: 'POST',
        body: new URLSearchParams({
          __action: action,
          __csrf_token: locals.__csrf_token,
          file_edit_contents: b64EncodeUnicode(fileEditContents),
          file_edit_orig_hash: locals.file_edit_orig_hash,
        }),
      });
      assert.equal(res.status, 200);
      page = await res.text();
    });
    it('should parse', function () {
      locals.$ = cheerio.load(page);
    });
    if (action === 'save_and_sync') {
      verifyEdit(expectedToFindResults, expectedToFindChoice);
    }
  });
}

function jsonToContents(json: Record<string, any>) {
  return JSON.stringify(json, null, 4) + '\n';
}

function findEditUrl(name: string, selector: string, url: string, expectedEditUrl: string) {
  describe(`GET to ${name}`, function () {
    it('should load successfully', async () => {
      const res = await fetch(url);
      assert.equal(res.status, 200);
      page = await res.text();
    });
    it('should parse', function () {
      locals.$ = cheerio.load(page);
    });
    it(`should contain edit link at ${selector}`, function () {
      elemList = locals.$(selector);
      assert.lengthOf(elemList, 1);
    });
    it('should match expected url in edit link', function () {
      assert.equal(siteUrl + elemList[0].attribs.href, expectedEditUrl);
    });
  });
}

/**
 * Verifies the structure of the editor page. The editor renders its file
 * contents client-side with Ace, which a Cheerio test cannot see; on-disk
 * contents are asserted separately with `verifyFileOnLiveDisk`, and the
 * client-side editor behavior is covered by `tests/e2e/fileEditor.spec.ts`.
 */
function verifyEdit(expectedToFindResults: boolean, expectedToFindChoice: boolean) {
  it('should have a CSRF token', function () {
    elemList = locals.$('form[name="editor-form"] input[name="__csrf_token"]');
    assert.lengthOf(elemList, 1);
    assert.nestedProperty(elemList[0], 'attribs.value');
    locals.__csrf_token = elemList[0].attribs.value;
    assert.isString(locals.__csrf_token);
  });
  it('should have a file_edit_orig_hash', function () {
    elemList = locals.$('form[name="editor-form"] input[name="file_edit_orig_hash"]');
    assert.lengthOf(elemList, 1);
    assert.nestedProperty(elemList[0], 'attribs.value');
    locals.file_edit_orig_hash = elemList[0].attribs.value;
    assert.isString(locals.file_edit_orig_hash);
  });
  it(`should have results of save and sync - ${expectedToFindResults}`, function () {
    elemList = locals.$('form[name="editor-form"] #job-sequence-results');
    assert.lengthOf(elemList, expectedToFindResults ? 1 : 0);
  });
  it(`should ${expectedToFindChoice ? '' : 'not '}show the version conflict chooser`, function () {
    assert.lengthOf(locals.$('h4:contains("Their version")'), expectedToFindChoice ? 1 : 0);
  });
}

function editGet(url: string, expectedToFindResults: boolean, expectedToFindChoice: boolean) {
  describe('GET to edit url', function () {
    it('should load successfully', async () => {
      const res = await fetch(url);
      assert.equal(res.status, 200);
      page = await res.text();
    });
    it('should parse', function () {
      locals.$ = cheerio.load(page);
    });
    verifyEdit(expectedToFindResults, expectedToFindChoice);
  });
}

function doEdits(data: {
  url: string;
  path: string;
  contentsA: string;
  contentsB: string;
  contentsC: string;
  contentsX: string;
  isJson: boolean;
}) {
  describe(`edit ${data.path}`, function () {
    // "live" is a clone of origin (this is what's on the production server)
    // "dev" is a clone of origin (this is what's on someone's laptop)
    // "origin" is the bare git repo
    //
    // in LIVE
    // - writeAndCommitFileInLive does git commit
    // - pullInLive does git pull
    // in DEV
    // - pullAndVerifyFileInDev does git pull
    // - writeAndPushFileInDev does git push
    //
    // Remember that "origHash" has whatever was on disk at last GET.
    //
    // The below tests are annotated with state of the file under test in
    // several locations:
    //
    // (live at last GET, live, dev, origin)
    //
    // Note that "live at last GET" refers to the fact that GET responses
    // include the hash of the file on disk at the time of the GET, which
    // is used to detect concurrent modifications. `editGet` and `editPost`
    // store this hash in `locals` and include it in subsequent `POST` requests.

    editGet(data.url, false, false);
    verifyFileOnLiveDisk(data.path, data.contentsA);
    // (A, A, A, A)

    editPost('save_and_sync', data.contentsB, data.url, true, false);
    waitForJobSequence(locals, 'Success');
    verifyFileOnLiveDisk(data.path, data.contentsB);
    // (B, B, A, B)

    verifyAlert('alert-success', 'File was saved and synced successfully.');

    pullAndVerifyFileInDev(data.path, data.contentsB);
    // (B, B, B, B)

    editGet(data.url, false, false);
    verifyFileOnLiveDisk(data.path, data.contentsB);
    // (B, B, B, B)

    writeAndCommitFileInLive(data.path, data.contentsA);
    // (B, A, B, B)

    editGet(data.url, false, false);
    verifyFileOnLiveDisk(data.path, data.contentsA);
    // (A, A, B, B)

    writeAndCommitFileInLive(data.path, data.contentsB);
    // (A, B, B, B)

    editPost('save_and_sync', data.contentsC, data.url, true, true);
    waitForJobSequence(locals, 'Error');
    // The conflicting save is rejected: contents C live only in the editor's
    // draft, so the live disk still holds their version (B). The draft contents
    // are verified by `tests/e2e/fileEditor.spec.ts`.
    verifyFileOnLiveDisk(data.path, data.contentsB);
    // (B, B, B, B)

    pullAndVerifyFileInDev(data.path, data.contentsB);
    // (B, B, B, B)

    editGet(data.url, false, false);
    verifyFileOnLiveDisk(data.path, data.contentsB);
    // (B, B, B, B)

    editPost('save_and_sync', data.contentsA, data.url, true, false);
    waitForJobSequence(locals, 'Success');
    verifyFileOnLiveDisk(data.path, data.contentsA);
    // (A, A, B, A)

    pullAndVerifyFileInDev(data.path, data.contentsA);
    // (A, A, A, A)

    writeAndPushFileInDev('README.md', `New readme to test edit of ${data.path}`);
    // (A, A, A*, A*)

    editGet(data.url, false, false);
    verifyFileOnLiveDisk(data.path, data.contentsA);
    // (A, A, A*, A*)

    editPost('save_and_sync', data.contentsC, data.url, true, false);
    waitForJobSequence(locals, 'Success');
    verifyFileOnLiveDisk(data.path, data.contentsC);
    // (C, C, A*, C)

    pullAndVerifyFileInDev(data.path, data.contentsC);
    // (C, C, C, C)

    writeAndPushFileInDev('README.md', `Another new readme to test edit of ${data.path}`);
    // (C, C, C*, C*)

    editGet(data.url, false, false);
    verifyFileOnLiveDisk(data.path, data.contentsC);
    // (C, C, C*, C*)

    editPost('save_and_sync', data.contentsB, data.url, true, false);
    waitForJobSequence(locals, 'Success');
    verifyFileOnLiveDisk(data.path, data.contentsB);
    // (B, B, C*, B)

    editPost('save_and_sync', data.contentsA, data.url, true, false);
    waitForJobSequence(locals, 'Success');
    verifyFileOnLiveDisk(data.path, data.contentsA);
    // (A, A, C*, A)

    editPost('save_and_sync', data.contentsB, data.url, true, false);
    waitForJobSequence(locals, 'Success');
    verifyFileOnLiveDisk(data.path, data.contentsB);
    // (B, B, C*, B)

    if (data.isJson) {
      editPost('save_and_sync', data.contentsX, data.url, true, false);
      waitForJobSequence(locals, 'Error');
      verifyFileOnLiveDisk(data.path, data.contentsX);
      // (X, X, C*, X) <- successful push, sync completed with per-entity errors

      verifyAlert(
        'alert-danger',
        'File was saved, but it contains errors that prevented it from syncing.',
      );

      pullAndVerifyFileInDev(data.path, data.contentsX);
      // (X, X, X, X)

      editPost('save_and_sync', data.contentsA, data.url, true, false);
      waitForJobSequence(locals, 'Success');
      verifyFileOnLiveDisk(data.path, data.contentsA);
      // (A, A, X, A)

      pullAndVerifyFileInDev(data.path, data.contentsA);
      // (A, A, A, A)
    }
  });
}

function writeAndCommitFileInLive(fileName: string, fileContents: string) {
  describe(`commit a change to ${fileName} by exec`, function () {
    it('should write', async () => {
      await fs.writeFile(path.join(courseRepo.courseLiveDir, fileName), fileContents);
    });
    it('should add', async () => {
      await execa('git', ['add', '-A'], {
        cwd: courseRepo.courseLiveDir,
        env: process.env,
      });
    });
    it('should commit', async () => {
      await execa('git', ['commit', '-m', 'commit from writeFile'], {
        cwd: courseRepo.courseLiveDir,
        env: process.env,
      });
    });
  });
}

function verifyFileOnLiveDisk(fileName: string, fileContents: string) {
  describe(`verify contents of ${fileName} on the live disk`, function () {
    it('should match contents', function () {
      assert.strictEqual(
        readFileSync(path.join(courseRepo.courseLiveDir, fileName), 'utf-8'),
        fileContents,
      );
    });
  });
}

function pushFromLive() {
  describe('push live repo to origin', function () {
    it('should push', async () => {
      await execa('git', ['push'], {
        cwd: courseRepo.courseLiveDir,
        env: process.env,
      });
    });
  });
}

function pullAndVerifyFileInDev(fileName: string, fileContents: string) {
  describe(`pull in dev and verify contents of ${fileName}`, function () {
    it('should pull', async () => {
      await execa('git', ['pull'], {
        cwd: courseRepo.courseDevDir,
        env: process.env,
      });
    });
    it('should match contents', function () {
      assert.strictEqual(
        readFileSync(path.join(courseRepo.courseDevDir, fileName), 'utf-8'),
        fileContents,
      );
    });
  });
}

function pullAndVerifyFileNotInDev(fileName: string) {
  describe(`pull in dev and verify ${fileName} does not exist`, function () {
    it('should pull', async () => {
      await execa('git', ['pull'], {
        cwd: courseRepo.courseDevDir,
        env: process.env,
      });
    });
    it('should not exist', async () => {
      assert.isFalse(await fs.pathExists(path.join(courseRepo.courseDevDir, fileName)));
    });
  });
}

function writeAndPushFileInDev(fileName: string, fileContents: string) {
  describe(`write ${fileName} in courseDev and push to courseOrigin`, function () {
    it('should write', async () => {
      await fs.writeFile(path.join(courseRepo.courseDevDir, fileName), fileContents);
    });
    it('should add', async () => {
      await execa('git', ['add', '-A'], {
        cwd: courseRepo.courseDevDir,
        env: process.env,
      });
    });
    it('should commit', async () => {
      await execa('git', ['commit', '-m', 'commit from writeFile'], {
        cwd: courseRepo.courseDevDir,
        env: process.env,
      });
    });
    it('should push', async () => {
      await execa('git', ['push'], {
        cwd: courseRepo.courseDevDir,
        env: process.env,
      });
    });
  });
}

function verifyAlert(expectedClass: string, expectedMessage: string) {
  describe('verify alert banner', function () {
    it(`should show ${expectedClass}`, function () {
      const alert = locals.$('[data-testid="save-sync-alert"]');
      assert.lengthOf(alert, 1);
      assert.isTrue(alert.hasClass(expectedClass));
      assert.include(alert.text(), expectedMessage);
    });
  });
}

function waitForJobSequence(
  locals: { job_sequence_id?: string },
  expectedResult: 'Success' | 'Error',
) {
  describe('The job sequence', function () {
    it('should have an id', async () => {
      const jobSequence = await sqldb.queryRow(sql.select_last_job_sequence, JobSequenceSchema);
      locals.job_sequence_id = jobSequence.id;
    });
    it('should complete', async () => {
      await helperServer.waitForJobSequenceStatus(locals.job_sequence_id!, expectedResult);
    });
  });
}

async function uploadFiles({
  url,
  filePath,
  workingPath,
  files,
}: {
  url: string;
  filePath?: string;
  workingPath?: string;
  files: { filename: string; contents: Buffer }[];
}) {
  const getResponse = await fetch(url);
  assert.isTrue(getResponse.ok);
  const $ = cheerio.load(await getResponse.text());
  const uploadButton =
    filePath == null
      ? $('#instructorFileUploadForm-New')
      : $(`tr:has(a:contains("${path.basename(filePath)}"))`).find(
          'button[id^="instructorFileUploadForm-"]',
        );
  assert.lengthOf(uploadButton, 1);
  const uploadForm = cheerio.load(uploadButton.attr('data-bs-content')!);
  const csrfToken = uploadForm('input[name="__csrf_token"]').attr('value')!;
  assert.isString(csrfToken);

  const formData = new FormData();
  formData.append('__action', 'upload_file');
  formData.append('__csrf_token', csrfToken);
  if (filePath != null) formData.append('file_path', filePath);
  if (workingPath != null) formData.append('working_path', workingPath);
  for (const file of files) {
    formData.append('files', new Blob([Buffer.from(file.contents)]), file.filename);
  }

  return await fetch(url, { method: 'POST', body: formData });
}

function doFiles(data: {
  title: string;
  url: string;
  path: string;
  clientFilesDir: string;
  serverFilesDir?: string;
  testFilesDir?: string;
}) {
  describe(`test file handlers for ${data.title}`, function () {
    describe('Files', function () {
      testUploadFile({
        fileViewBaseUrl: data.url,
        url: data.url,
        path: path.join(data.path, 'testfile.txt'),
        newButtonId: 'New',
        contents: 'This is a line of text.',
        filename: 'testfile.txt',
      });

      testUploadFile({
        fileViewBaseUrl: data.url,
        url: data.url,
        path: path.join(data.path, 'testfile.txt'),
        contents: 'This is a different line of text.',
        filename: 'anotherfile.txt',
      });

      testRenameFile({
        url: data.url,
        path: path.join(data.path, 'subdir', 'testfile.txt'),
        contents: 'This is a different line of text.',
        new_file_name: path.join('subdir', 'testfile.txt'),
      });

      testDeleteFile({
        url: data.url + '/' + encodePath(path.join(data.path, 'subdir')),
        path: path.join(data.path, 'subdir', 'testfile.txt'),
      });

      testUploadMultipleFiles({
        fileViewBaseUrl: data.url,
        url: data.url,
        workingDirPath: data.path,
        newButtonId: 'New',
        files: [
          {
            filename: 'multi-file-1.txt',
            contents: 'First file uploaded in a single request.',
          },
          {
            filename: 'multi-file-2.txt',
            contents: 'Second file uploaded in a single request.',
          },
        ],
      });
    });
    describe('Client Files', function () {
      testUploadFile({
        fileViewBaseUrl: data.url,
        url: data.url,
        path: path.join(data.path, data.clientFilesDir, 'testfile.txt'),
        newButtonId: 'NewClient',
        contents: 'This is a line of text.',
        filename: 'testfile.txt',
      });

      testUploadFile({
        fileViewBaseUrl: data.url,
        url: data.url + '/' + encodePath(path.join(data.path, data.clientFilesDir)),
        path: path.join(data.path, data.clientFilesDir, 'testfile.txt'),
        contents: 'This is a different line of text.',
        filename: 'anotherfile.txt',
      });

      testRenameFile({
        url: data.url + '/' + encodePath(path.join(data.path, data.clientFilesDir)),
        path: path.join(data.path, data.clientFilesDir, 'subdir', 'testfile.txt'),
        contents: 'This is a different line of text.',
        new_file_name: path.join('subdir', 'testfile.txt'),
      });

      testDeleteFile({
        url: data.url + '/' + encodePath(path.join(data.path, data.clientFilesDir, 'subdir')),
        path: path.join(data.path, data.clientFilesDir, 'subdir', 'testfile.txt'),
      });
    });
    const { serverFilesDir } = data;
    if (serverFilesDir) {
      describe('Server Files', function () {
        testUploadFile({
          fileViewBaseUrl: data.url,
          url: data.url,
          path: path.join(data.path, serverFilesDir, 'testfile.txt'),
          newButtonId: 'NewServer',
          contents: 'This is a line of text.',
          filename: 'testfile.txt',
        });

        testUploadFile({
          fileViewBaseUrl: data.url,
          url: data.url + '/' + encodePath(path.join(data.path, serverFilesDir)),
          path: path.join(data.path, serverFilesDir, 'testfile.txt'),
          contents: 'This is a different line of text.',
          filename: 'anotherfile.txt',
        });

        testRenameFile({
          url: data.url + '/' + encodePath(path.join(data.path, serverFilesDir)),
          path: path.join(data.path, serverFilesDir, 'subdir', 'testfile.txt'),
          contents: 'This is a different line of text.',
          new_file_name: path.join('subdir', 'testfile.txt'),
        });

        testDeleteFile({
          url: data.url + '/' + encodePath(path.join(data.path, serverFilesDir, 'subdir')),
          path: path.join(data.path, serverFilesDir, 'subdir', 'testfile.txt'),
        });
      });
    }
    if (data.testFilesDir) {
      describe('Test Files', function () {
        if (data.testFilesDir) {
          testUploadFile({
            fileViewBaseUrl: data.url,
            url: data.url,
            path: path.join(data.path, data.testFilesDir, 'testfile.txt'),
            newButtonId: 'NewTest',
            contents: 'This is a line of text.',
            filename: 'testfile.txt',
          });

          testUploadFile({
            fileViewBaseUrl: data.url,
            url: data.url + '/' + encodePath(path.join(data.path, data.testFilesDir)),
            path: path.join(data.path, data.testFilesDir, 'testfile.txt'),
            contents: 'This is a different line of text.',
            filename: 'anotherfile.txt',
          });

          testRenameFile({
            url: data.url + '/' + encodePath(path.join(data.path, data.testFilesDir)),
            path: path.join(data.path, data.testFilesDir, 'subdir', 'testfile.txt'),
            contents: 'This is a different line of text.',
            new_file_name: path.join('subdir', 'testfile.txt'),
          });

          testDeleteFile({
            url: data.url + '/' + encodePath(path.join(data.path, data.testFilesDir, 'subdir')),
            path: path.join(data.path, data.testFilesDir, 'subdir', 'testfile.txt'),
          });
        }
      });
    }
    describe('Files with % in name', function () {
      testUploadFile({
        fileViewBaseUrl: data.url,
        url: data.url,
        path: path.join(data.path, 'test%file.txt'),
        newButtonId: 'New',
        contents: 'This is a line of text in a file with percent.',
        filename: 'test%file.txt',
      });

      testUploadFile({
        fileViewBaseUrl: data.url,
        url: data.url,
        path: path.join(data.path, 'test%file.txt'),
        contents: 'This is a different line of text in a file with percent.',
        filename: 'test%file.txt',
      });

      // TODO Rename currently has very restrictive naming conventions that
      // don't allow for this kind of name. Once this is removed it should be
      // possible to enable the test below.

      // testRenameFile({
      //   url: data.url,
      //   path: path.join(data.path, 'sub%dir', 'test%file.txt'),
      //   contents: 'This is a line of text in a file with percent.',
      //   new_file_name: path.join('sub%dir', 'test%file.txt'),
      // });

      testDeleteFile({
        url: data.url + '/' + encodePath(data.path),
        path: path.join(data.path, 'test%file.txt'),
      });
    });
  });
}

function testUploadFile(params: {
  fileViewBaseUrl: string;
  url: string;
  path: string;
  newButtonId?: string;
  contents: string;
  filename: string;
}) {
  describe(`GET to ${params.url}`, () => {
    it('should load successfully', async () => {
      const res = await fetch(params.url);
      assert.isOk(res.ok);
      locals.$ = cheerio.load(await res.text());
    });
    it('should have a CSRF token and either a file_path or a working_path', () => {
      if (params.newButtonId) {
        elemList = locals.$(`button[id="instructorFileUploadForm-${params.newButtonId}"]`);
      } else {
        const row = locals.$(`tr:has(a:contains("${params.path.split('/').pop()}"))`);
        elemList = row.find('button[id^="instructorFileUploadForm-"]');
      }
      assert.lengthOf(elemList, 1);
      const $ = cheerio.load(elemList[0].attribs['data-bs-content']);
      // __csrf_token
      elemList = $('input[name="__csrf_token"]');
      assert.lengthOf(elemList, 1);
      assert.nestedProperty(elemList[0], 'attribs.value');
      locals.__csrf_token = elemList[0].attribs.value;
      assert.isString(locals.__csrf_token);
      // file_path or working_path
      if (!params.newButtonId) {
        elemList = $('input[name="file_path"]');
        assert.lengthOf(elemList, 1);
        assert.nestedProperty(elemList[0], 'attribs.value');
        locals.file_path = elemList[0].attribs.value;
        locals.working_path = undefined;
      } else {
        elemList = $('input[name="working_path"]');
        assert.lengthOf(elemList, 1);
        assert.nestedProperty(elemList[0], 'attribs.value');
        locals.working_path = elemList[0].attribs.value;
        locals.file_path = undefined;
      }
    });
  });

  describe(`POST to ${params.url} with action upload_file`, function () {
    it('should load successfully', async () => {
      const formData = new FormData();
      formData.append('__action', 'upload_file');
      formData.append('__csrf_token', locals.__csrf_token);
      formData.append('files', new Blob([Buffer.from(params.contents)]), params.filename);

      if (locals.file_path) {
        formData.append('file_path', locals.file_path);
      } else if (locals.working_path) {
        formData.append('working_path', locals.working_path);
      } else {
        assert.fail('found neither file_path nor working_path');
      }

      const res = await fetch(params.url, { method: 'POST', body: formData });
      assert.isOk(res.ok);
      locals.$ = cheerio.load(await res.text());
    });
  });

  describe('Uploaded file is available', function () {
    it('file view should match contents', async () => {
      const res = await fetch(`${params.fileViewBaseUrl}/${encodePath(params.path)}`);
      assert.isOk(res.ok);
      locals.$ = cheerio.load(await res.text());
      const pre = locals.$('.card-body pre');
      assert.lengthOf(pre, 1);
      assert.strictEqual(pre.text(), params.contents);
    });

    it('file download should match contents', async () => {
      const downloadUrl = locals.$('.card-header a:contains("Download")').attr('href');
      const res = await fetch(`${siteUrl}${downloadUrl}`);
      assert.isOk(res.ok);
      assert.strictEqual(await res.text(), params.contents);
    });
  });

  pullAndVerifyFileInDev(params.path, params.contents);
}

function testUploadMultipleFiles(params: {
  fileViewBaseUrl: string;
  url: string;
  workingDirPath: string;
  newButtonId: string;
  files: { filename: string; contents: string }[];
}) {
  describe(`GET to ${params.url} for multi-file upload`, () => {
    it('should load successfully', async () => {
      const res = await fetch(params.url);
      assert.isOk(res.ok);
      locals.$ = cheerio.load(await res.text());
    });
    it('should have a CSRF token and a working_path', () => {
      elemList = locals.$(`button[id="instructorFileUploadForm-${params.newButtonId}"]`);
      assert.lengthOf(elemList, 1);
      const $ = cheerio.load(elemList[0].attribs['data-bs-content']);

      elemList = $('input[name="__csrf_token"]');
      assert.lengthOf(elemList, 1);
      assert.nestedProperty(elemList[0], 'attribs.value');
      locals.__csrf_token = elemList[0].attribs.value;
      assert.isString(locals.__csrf_token);

      elemList = $('input[name="working_path"]');
      assert.lengthOf(elemList, 1);
      assert.nestedProperty(elemList[0], 'attribs.value');
      locals.working_path = elemList[0].attribs.value;
    });
  });

  describe(`POST to ${params.url} with action upload_file and multiple files`, function () {
    it('should load successfully', async () => {
      const formData = new FormData();
      formData.append('__action', 'upload_file');
      formData.append('__csrf_token', locals.__csrf_token);
      formData.append('working_path', locals.working_path);

      for (const file of params.files) {
        formData.append('files', new Blob([Buffer.from(file.contents)]), file.filename);
      }

      const res = await fetch(params.url, { method: 'POST', body: formData });
      assert.isOk(res.ok);
      locals.$ = cheerio.load(await res.text());
    });
  });

  describe('Uploaded files are available', function () {
    params.files.forEach((file) => {
      const uploadedPath = path.join(params.workingDirPath, file.filename);

      it(`file view for ${file.filename} should match contents`, async () => {
        const res = await fetch(`${params.fileViewBaseUrl}/${encodePath(uploadedPath)}`);
        assert.isOk(res.ok);
        locals.$ = cheerio.load(await res.text());
        const pre = locals.$('.card-body pre');
        assert.lengthOf(pre, 1);
        assert.strictEqual(pre.text(), file.contents);
      });

      pullAndVerifyFileInDev(uploadedPath, file.contents);
    });
  });

  describe(`POST to ${params.url} with duplicate file names`, function () {
    it('should load successfully', async () => {
      const formData = new FormData();
      formData.append('__action', 'upload_file');
      formData.append('__csrf_token', locals.__csrf_token);
      formData.append('working_path', locals.working_path);

      for (const file of params.files) {
        formData.append('files', new Blob([Buffer.from(file.contents)]), file.filename);
        formData.append('files', new Blob([Buffer.from(file.contents + ' (copy)')]), file.filename);
      }

      const res = await fetch(params.url, { method: 'POST', body: formData });
      assert.isNotOk(res.ok);
      const text = await res.text();
      assert.include(text, 'Duplicate destination paths in upload');
    });
  });
}

function testRenameFile(params: {
  url: string;
  path: string;
  contents: string;
  new_file_name: string;
}) {
  describe(`GET to ${params.url}`, () => {
    it('should load successfully', async () => {
      const res = await fetch(params.url);
      assert.isOk(res.ok);
      locals.$ = cheerio.load(await res.text());
    });
    it('should have a CSRF token, old_file_name, working_path', () => {
      const row = locals.$(`tr:has(a:contains("${params.path.split('/').pop()}"))`);
      elemList = row.find('button[data-testid="rename-file-button"]');
      assert.lengthOf(elemList, 1);
      const $ = cheerio.load(elemList[0].attribs['data-bs-content']);
      // __csrf_token
      elemList = $('input[name="__csrf_token"]');
      assert.lengthOf(elemList, 1);
      assert.nestedProperty(elemList[0], 'attribs.value');
      locals.__csrf_token = elemList[0].attribs.value;
      assert.isString(locals.__csrf_token);
      // old_file_name
      elemList = $('input[name="old_file_name"]');
      assert.lengthOf(elemList, 1);
      assert.nestedProperty(elemList[0], 'attribs.value');
      locals.old_file_name = elemList[0].attribs.value;
      assert.equal(locals.old_file_name, params.path.split('/').pop());
      // working_path
      elemList = $('input[name="working_path"]');
      assert.lengthOf(elemList, 1);
      assert.nestedProperty(elemList[0], 'attribs.value');
      locals.working_path = elemList[0].attribs.value;
    });
  });

  describe(`POST to ${params.url} with action rename_file`, function () {
    it('should load successfully', async () => {
      const res = await fetch(params.url, {
        method: 'POST',
        body: new URLSearchParams({
          __action: 'rename_file',
          __csrf_token: locals.__csrf_token,
          working_path: locals.working_path,
          old_file_name: locals.old_file_name,
          new_file_name: params.new_file_name,
        }),
      });
      assert.isOk(res.ok);
      locals.$ = cheerio.load(await res.text());
    });
  });

  pullAndVerifyFileInDev(params.path, params.contents);
}

function testDeleteFile(params: { url: string; path: string }) {
  describe(`GET to ${params.url}`, () => {
    it('should load successfully', async () => {
      const res = await fetch(params.url);
      assert.isOk(res.ok);
      locals.$ = cheerio.load(await res.text());
    });
    it('should have a CSRF token and a file_path', () => {
      const row = locals.$(`tr:has(a:contains("${params.path.split('/').pop()}"))`);
      elemList = row.find('button[data-testid="delete-file-button"]');
      assert.lengthOf(elemList, 1);
      const $ = cheerio.load(elemList[0].attribs['data-bs-content']);
      // __csrf_token
      elemList = $('input[name="__csrf_token"]');
      assert.lengthOf(elemList, 1);
      assert.nestedProperty(elemList[0], 'attribs.value');
      locals.__csrf_token = elemList[0].attribs.value;
      assert.isString(locals.__csrf_token);
      // file_path
      elemList = $('input[name="file_path"]');
      assert.lengthOf(elemList, 1);
      assert.nestedProperty(elemList[0], 'attribs.value');
      locals.file_path = elemList[0].attribs.value;
      assert.equal(locals.file_path, params.path);
    });
  });

  describe(`POST to ${params.url} with action delete_file`, function () {
    it('should load successfully', async () => {
      const res = await fetch(params.url, {
        method: 'POST',
        body: new URLSearchParams({
          __action: 'delete_file',
          __csrf_token: locals.__csrf_token,
          file_path: locals.file_path,
        }),
      });
      assert.isOk(res.ok);
    });
  });

  pullAndVerifyFileNotInDev(params.path);
}
