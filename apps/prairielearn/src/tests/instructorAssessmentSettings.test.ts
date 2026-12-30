import { randomUUID } from 'node:crypto';
import * as path from 'path';

import { execa } from 'execa';
import fs from 'fs-extra';
import { afterAll, assert, beforeAll, describe, expect, test, vi } from 'vitest';
import { z } from 'zod';

import { execute, loadSqlEquiv, queryRow } from '@prairielearn/postgres';
import { generatePrefixCsrfToken } from '@prairielearn/signed-token';
import { getAppError } from '@prairielearn/trpc/client';

import { b64EncodeUnicode } from '../lib/base64-util.js';
import * as chunks from '../lib/chunks.js';
import { getAssessmentTrpcUrl } from '../lib/client/url.js';
import { config } from '../lib/config.js';
import { pullAndUpdateCourse } from '../lib/course.js';
import { AssessmentSchema } from '../lib/db-types.js';
import { computeFileContentHash, computeScopedJsonHash } from '../lib/editorUtil.js';
import { features } from '../lib/features/index.js';
import { encodePath } from '../lib/uri-util.js';
import { selectAssessmentById, selectAssessmentByShortName } from '../models/assessment.js';
import { insertCoursePermissionsByUserUid } from '../models/course-permissions.js';
import { getCourseCommitHash, selectCourseById } from '../models/course.js';
import { type AssessmentJsonInput } from '../schemas/infoAssessment.js';
import * as courseDB from '../sync/course-db.js';
import {
  type AssessmentSettingsError,
  settingsScope,
} from '../trpc/assessment/assessment-settings.js';
import { createAssessmentTrpcClient } from '../trpc/assessment/client.js';

import {
  type CourseRepoFixture,
  commitOriginAndSync,
  createCourseRepoFixture,
  updateCourseRepository,
} from './helperCourse.js';
import * as helperServer from './helperServer.js';
import { getConfiguredUser, getOrCreateUser, withUser } from './utils/auth.js';
import { withConfig } from './utils/config.js';

const sql = loadSqlEquiv(import.meta.url);

const courseTemplateDir = path.join(import.meta.dirname, 'testFileEditor', 'courseTemplate');
const siteUrl = `http://localhost:${config.serverPort}`;

let courseRepo: CourseRepoFixture;
let assessmentLiveInfoPath: string;
let assessmentDevInfoPath: string;

function assessmentLiveDir() {
  return path.join(courseRepo.courseLiveDir, 'courseInstances', 'Fa18', 'assessments');
}

function assessmentDevDir() {
  return path.join(courseRepo.courseDevDir, 'courseInstances', 'Fa18', 'assessments');
}

async function getOrigHash(infoPath: string) {
  return (await computeScopedJsonHash<AssessmentJsonInput>(infoPath, settingsScope)) ?? '';
}

async function setQuestionsPrivateForCourse(course_id: string) {
  await execute(sql.update_questions_sharing_private, { course_id });
}

async function setAssessmentSharingFilesPublic(sharePublicly: boolean) {
  const fileUpdates = [
    {
      relPath: 'questions/test/question/info.json',
      properties: ['sharePublicly', 'shareSourcePublicly'],
    },
    {
      relPath: 'courseInstances/Fa18/assessments/A1/infoAssessment.json',
      properties: ['shareSourcePublicly'],
    },
  ];

  for (const fileUpdate of fileUpdates) {
    const absPath = path.join(courseRepo.courseOriginDir, fileUpdate.relPath);
    const info = await fs.readJSON(absPath);
    for (const property of fileUpdate.properties) {
      if (sharePublicly) {
        info[property] = true;
      } else {
        delete info[property];
      }
    }
    await fs.writeJSON(absPath, info, { spaces: 2 });
  }

  await commitOriginAndSync(
    courseRepo,
    sharePublicly ? 'Share test assessment' : 'Unshare test assessment',
    fileUpdates.map((u) => u.relPath),
  );
}

async function setCourseInstanceSharingFilePublic(sharePublicly: boolean) {
  const relPath = 'courseInstances/Fa18/infoCourseInstance.json';
  const absPath = path.join(courseRepo.courseOriginDir, relPath);
  const info = await fs.readJSON(absPath);
  if (sharePublicly) {
    info.shareSourcePublicly = true;
  } else {
    delete info.shareSourcePublicly;
  }
  await fs.writeJSON(absPath, info, { spaces: 2 });

  await commitOriginAndSync(
    courseRepo,
    sharePublicly ? 'Share test course instance' : 'Unshare test course instance',
    [relPath],
  );
}

async function createTrpcClient(assessmentId: string) {
  const user = await getConfiguredUser();
  const trpcPath = getAssessmentTrpcUrl({
    courseInstanceId: '1',
    assessmentId,
  });
  const csrfToken = generatePrefixCsrfToken(
    {
      url: trpcPath,
      authn_user_id: user.id,
    },
    config.secretKey,
  );
  return createAssessmentTrpcClient({
    csrfToken,
    courseInstanceId: '1',
    assessmentId,
    urlBase: siteUrl,
  });
}

const defaultMutationFields = {
  text: '',
  allow_issue_reporting: true,
  allow_personal_notes: true,
  multiple_instance: false,
  auto_close: true,
  require_honor_code: true,
  honor_code: '',
  max_points: null,
  max_bonus_points: null,
  constant_question_value: false,
  shuffle_questions: false,
  advance_score_perc: null,
  allow_real_time_grading: true,
  grade_rate_minutes: null,
};

describe('Editing assessment settings', { concurrent: false }, () => {
  beforeAll(async () => {
    courseRepo = await createCourseRepoFixture(courseTemplateDir);
    assessmentLiveInfoPath = path.join(assessmentLiveDir(), 'HW1', 'infoAssessment.json');
    assessmentDevInfoPath = path.join(assessmentDevDir(), 'HW1', 'infoAssessment.json');
    await helperServer.before(courseRepo.courseLiveDir)();
    await updateCourseRepository({ courseId: '1', repository: courseRepo.courseOriginDir });
    // The sharing-related tests below rely on the share_source_publicly server-side
    // validation, which only runs when this feature flag is enabled.
    await features.enable('question-sharing');
  });

  afterAll(async () => {
    await features.disable('question-sharing');
    await helperServer.after();
  });

  test('access the test assessment info file', async () => {
    const assessmentInfo = JSON.parse(await fs.readFile(assessmentLiveInfoPath, 'utf8'));
    assert.equal(assessmentInfo.title, 'Homework for file editor test');
  });

  test('change assessment info', async () => {
    const trpcClient = await createTrpcClient('1');
    const result = await trpcClient.assessmentSettings.updateAssessment.mutate({
      title: 'Test Title',
      set: 'Practice Quiz',
      number: '1',
      module: 'Module2',
      short_name: 'HW2',
      ...defaultMutationFields,
      origHash: await getOrigHash(assessmentLiveInfoPath),
    });
    assert.ok(result.origHash);
  });

  test('verify assessment info change', async () => {
    assessmentLiveInfoPath = path.join(assessmentLiveDir(), 'HW2', 'infoAssessment.json');
    const assessmentLiveInfo = JSON.parse(await fs.readFile(assessmentLiveInfoPath, 'utf8'));
    assert.equal(assessmentLiveInfo.title, 'Test Title');
    assert.equal(assessmentLiveInfo.type, 'Homework');
    assert.equal(assessmentLiveInfo.set, 'Practice Quiz');
    assert.equal(assessmentLiveInfo.number, '1');
    assert.equal(assessmentLiveInfo.module, 'Module2');
  });

  test('moves an assessment into a subdirectory using its short name', async () => {
    const trpcClient = await createTrpcClient('1');
    const result = await trpcClient.assessmentSettings.updateAssessment.mutate({
      title: 'Test Title',
      set: 'Practice Quiz',
      number: '1',
      module: 'Module2',
      short_name: 'nestedPath/HW2',
      ...defaultMutationFields,
      origHash: await getOrigHash(assessmentLiveInfoPath),
    });
    assert.ok(result.origHash);
  });

  test('removes the old directory after changing the short name', async () => {
    const assessmentDir = path.join(assessmentLiveDir(), 'HW2');
    assert.notOk(await fs.pathExists(assessmentDir));
    assessmentLiveInfoPath = path.join(
      assessmentLiveDir(),
      'nestedPath',
      'HW2',
      'infoAssessment.json',
    );
  });

  test('moves an assessment back out of a subdirectory', async () => {
    const trpcClient = await createTrpcClient('1');
    const result = await trpcClient.assessmentSettings.updateAssessment.mutate({
      title: 'Test Title',
      set: 'Practice Quiz',
      number: '1',
      module: 'Module2',
      short_name: 'HW2',
      ...defaultMutationFields,
      origHash: await getOrigHash(assessmentLiveInfoPath),
    });
    assert.ok(result.origHash);
    assessmentLiveInfoPath = path.join(assessmentLiveDir(), 'HW2', 'infoAssessment.json');
  });

  test('pull and verify changes', async () => {
    await execa('git', ['pull'], { cwd: courseRepo.courseDevDir, env: process.env });
    assessmentDevInfoPath = path.join(assessmentDevDir(), 'HW2', 'infoAssessment.json');
    const assessmentDevInfo = JSON.parse(await fs.readFile(assessmentDevInfoPath, 'utf8'));
    assert.equal(assessmentDevInfo.title, 'Test Title');
    assert.equal(assessmentDevInfo.type, 'Homework');
    assert.equal(assessmentDevInfo.set, 'Practice Quiz');
    assert.equal(assessmentDevInfo.number, '1');
    assert.equal(assessmentDevInfo.module, 'Module2');
  });

  test('verify assessment info change in db', async () => {
    const assessment = await queryRow(
      sql.select_assessment_by_id,
      { id: 1 },
      AssessmentSchema.extend({
        assessment_set_name: z.string(),
        assessment_module_name: z.string(),
      }),
    );
    assert.equal(assessment.title, 'Test Title');
    assert.equal(assessment.type, 'Homework');
    assert.equal(assessment.assessment_set_name, 'Practice Quiz');
    assert.equal(assessment.number, '1');
    assert.equal(assessment.assessment_module_name, 'Module2');
    assert.equal(assessment.short_name, 'HW2');
  });

  test('persists showQuestionTitles relative to the assessment type default', async () => {
    const trpcClient = await createTrpcClient('1');
    const assessmentInfo = JSON.parse(await fs.readFile(assessmentLiveInfoPath, 'utf8'));
    await trpcClient.assessmentSettings.updateAssessment.mutate({
      title: assessmentInfo.title,
      set: assessmentInfo.set,
      number: assessmentInfo.number,
      module: assessmentInfo.module ?? 'Default',
      short_name: 'HW2',
      ...defaultMutationFields,
      showQuestionTitles: false,
      origHash: await getOrigHash(assessmentLiveInfoPath),
    });

    let updatedAssessmentInfo = JSON.parse(await fs.readFile(assessmentLiveInfoPath, 'utf8'));
    assert.isFalse(updatedAssessmentInfo.showQuestionTitles);

    await trpcClient.assessmentSettings.updateAssessment.mutate({
      title: assessmentInfo.title,
      set: assessmentInfo.set,
      number: assessmentInfo.number,
      module: assessmentInfo.module ?? 'Default',
      short_name: 'HW2',
      ...defaultMutationFields,
      showQuestionTitles: true,
      origHash: await getOrigHash(assessmentLiveInfoPath),
    });

    updatedAssessmentInfo = JSON.parse(await fs.readFile(assessmentLiveInfoPath, 'utf8'));
    assert.notProperty(updatedAssessmentInfo, 'showQuestionTitles');

    await execa('git', ['pull'], { cwd: courseRepo.courseDevDir, env: process.env });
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
      // Viewer user creates their own tRPC client
      const trpcPath = getAssessmentTrpcUrl({
        courseInstanceId: '1',
        assessmentId: '1',
      });
      const csrfToken = generatePrefixCsrfToken(
        {
          url: trpcPath,
          authn_user_id: user.id,
        },
        config.secretKey,
      );
      const trpcClient = createAssessmentTrpcClient({
        csrfToken,
        courseInstanceId: '1',
        assessmentId: '1',
        urlBase: siteUrl,
      });

      try {
        await trpcClient.assessmentSettings.updateAssessment.mutate({
          title: 'Test Title - Unauthorized',
          set: 'Homework',
          number: '1',
          module: 'Module1',
          short_name: 'HW1',
          ...defaultMutationFields,
          origHash: await getOrigHash(assessmentLiveInfoPath),
        });
        assert.fail('Expected mutation to throw');
      } catch (err: unknown) {
        const appError = getAppError<AssessmentSettingsError['UpdateAssessment']>(err);
        assert.isNotNull(appError);
        assert.equal(appError.code, 'UNKNOWN');
        assert.include(appError.message, 'Access denied (must be a course editor)');
      }
    });
  });

  test('should not be able to submit without assessment info file', async () => {
    const origHash = await getOrigHash(assessmentLiveInfoPath);
    await fs.move(assessmentLiveInfoPath, `${assessmentLiveInfoPath}.bak`);
    try {
      const trpcClient = await createTrpcClient('1');
      try {
        await trpcClient.assessmentSettings.updateAssessment.mutate({
          title: 'Test Title - No Course Info',
          set: 'Homework',
          number: '1',
          module: 'Module1',
          short_name: 'HW1',
          ...defaultMutationFields,
          origHash,
        });
        assert.fail('Expected mutation to throw');
      } catch (err: unknown) {
        const appError = getAppError<AssessmentSettingsError['UpdateAssessment']>(err);
        assert.isNotNull(appError);
        assert.equal(appError.code, 'UNKNOWN');
        assert.match(appError.message, /ENOENT|no such file/i);
      }
    } finally {
      await fs.move(`${assessmentLiveInfoPath}.bak`, assessmentLiveInfoPath);
    }
  });

  test('should be able to submit without any changes', async () => {
    const assessmentInfo = JSON.parse(await fs.readFile(assessmentLiveInfoPath, 'utf8'));
    const trpcClient = await createTrpcClient('1');
    const result = await trpcClient.assessmentSettings.updateAssessment.mutate({
      title: assessmentInfo.title,
      set: assessmentInfo.set,
      number: assessmentInfo.number,
      module: assessmentInfo.module,
      short_name: 'HW2',
      ...defaultMutationFields,
      origHash: await getOrigHash(assessmentLiveInfoPath),
    });
    assert.ok(result.origHash);
  });

  test('should not be able to submit if repo course info file has been changed', async () => {
    const staleOrigHash = await getOrigHash(assessmentLiveInfoPath);

    const assessmentInfo = JSON.parse(await fs.readFile(assessmentDevInfoPath, 'utf8'));
    const newAssessmentInfo = { ...assessmentInfo, title: 'Test Title - Changed' };
    await fs.writeFile(assessmentDevInfoPath, JSON.stringify(newAssessmentInfo, null, 2));
    await execa('git', ['add', '-A'], { cwd: courseRepo.courseDevDir, env: process.env });
    await execa('git', ['commit', '-m', 'Change assessment info'], {
      cwd: courseRepo.courseDevDir,
      env: process.env,
    });
    await execa('git', ['push', 'origin', 'master'], {
      cwd: courseRepo.courseDevDir,
      env: process.env,
    });

    const trpcClient = await createTrpcClient('1');
    try {
      await trpcClient.assessmentSettings.updateAssessment.mutate({
        title: 'Test Title2',
        set: 'Homework',
        number: '1',
        module: 'Module1',
        short_name: 'HW1',
        ...defaultMutationFields,
        origHash: staleOrigHash,
      });
      assert.fail('Expected mutation to throw');
    } catch (err: unknown) {
      const appError = getAppError<AssessmentSettingsError['UpdateAssessment']>(err);
      assert.isNotNull(appError);
      assert.equal(appError.code, 'SYNC_JOB_FAILED');
    }
  });

  test('change the assessment short name', async () => {
    const trpcClient = await createTrpcClient('1');
    const result = await trpcClient.assessmentSettings.updateAssessment.mutate({
      title: 'Test Title',
      set: 'Homework',
      number: '1',
      module: 'Module1',
      short_name: 'A1',
      ...defaultMutationFields,
      origHash: await getOrigHash(assessmentLiveInfoPath),
    });
    assert.ok(result.origHash);
  });

  test('uses the new short name for the assessment directory', async () => {
    const assessmentDir = path.join(assessmentLiveDir(), 'A1');
    assert.ok(await fs.pathExists(assessmentDir));
    assessmentLiveInfoPath = path.join(assessmentDir, 'infoAssessment.json');
  });

  test('rejects a short name outside the assessments directory', async () => {
    const trpcClient = await createTrpcClient('1');
    try {
      await trpcClient.assessmentSettings.updateAssessment.mutate({
        title: 'Test Title',
        set: 'Homework',
        number: '1',
        module: 'Module1',
        short_name: '../A2',
        ...defaultMutationFields,
        origHash: await getOrigHash(assessmentLiveInfoPath),
      });
      assert.fail('Expected mutation to throw');
    } catch (err: unknown) {
      const appError = getAppError<AssessmentSettingsError['UpdateAssessment']>(err);
      assert.isNotNull(appError);
      assert.equal(appError.code, 'UNKNOWN');
      assert.match(appError.message, /path segments cannot start with a dot/i);
    }
  });

  test('cannot share assessment source publicly while it contains non-public questions', async () => {
    // Force every question on this course to be non-public, so the gate in the mutation
    // can detect them before reaching the file editor.
    await setQuestionsPrivateForCourse('1');

    const trpcClient = await createTrpcClient('1');
    const assessmentInfo = JSON.parse(await fs.readFile(assessmentLiveInfoPath, 'utf8'));
    try {
      await trpcClient.assessmentSettings.updateAssessment.mutate({
        title: assessmentInfo.title,
        set: assessmentInfo.set,
        number: assessmentInfo.number,
        module: assessmentInfo.module ?? 'Default',
        short_name: 'A1',
        ...defaultMutationFields,
        share_source_publicly: true,
        origHash: await getOrigHash(assessmentLiveInfoPath),
      });
      assert.fail('Expected mutation to throw');
    } catch (err: unknown) {
      const appError = getAppError<AssessmentSettingsError['UpdateAssessment']>(err);
      assert.isNotNull(appError);
      assert.equal(appError.code, 'UNKNOWN');
      assert.include(
        appError.message,
        'Cannot share this assessment publicly because it contains questions that are not publicly shared',
      );
    }
  });

  test('un-shares assessment source when its course instance is not publicly shared', async () => {
    await setAssessmentSharingFilesPublic(true);

    try {
      const trpcClient = await createTrpcClient('1');
      const assessmentInfo = JSON.parse(await fs.readFile(assessmentLiveInfoPath, 'utf8'));
      const result = await trpcClient.assessmentSettings.updateAssessment.mutate({
        title: assessmentInfo.title,
        set: assessmentInfo.set,
        number: assessmentInfo.number,
        module: assessmentInfo.module ?? 'Default',
        short_name: 'A1',
        ...defaultMutationFields,
        share_source_publicly: false,
        origHash: await getOrigHash(assessmentLiveInfoPath),
      });
      assert.ok(result.origHash);
      const updatedAssessmentInfo = JSON.parse(await fs.readFile(assessmentLiveInfoPath, 'utf8'));
      assert.isUndefined(updatedAssessmentInfo.shareSourcePublicly);
    } finally {
      await setAssessmentSharingFilesPublic(false);
    }
  });

  test('cannot un-share assessment source while its course instance is publicly shared', async () => {
    await setAssessmentSharingFilesPublic(true);
    await setCourseInstanceSharingFilePublic(true);

    try {
      const trpcClient = await createTrpcClient('1');
      const assessmentInfo = JSON.parse(await fs.readFile(assessmentLiveInfoPath, 'utf8'));
      await expect(
        trpcClient.assessmentSettings.updateAssessment.mutate({
          title: assessmentInfo.title,
          set: assessmentInfo.set,
          number: assessmentInfo.number,
          module: assessmentInfo.module ?? 'Default',
          short_name: 'A1',
          ...defaultMutationFields,
          share_source_publicly: false,
          origHash: await getOrigHash(assessmentLiveInfoPath),
        }),
      ).rejects.toThrow(
        'Cannot un-share this assessment publicly because its course instance is publicly shared',
      );
      const updatedAssessmentInfo = JSON.parse(await fs.readFile(assessmentLiveInfoPath, 'utf8'));
      assert.equal(updatedAssessmentInfo.shareSourcePublicly, true);
    } finally {
      await setCourseInstanceSharingFilePublic(false);
      await setAssessmentSharingFilesPublic(false);
    }
  });
});

describe('Assessment title sync', { concurrent: false }, () => {
  beforeAll(async () => {
    courseRepo = await createCourseRepoFixture({
      populateOrigin: async (origin) => {
        await fs.copy(courseTemplateDir, origin);
        const assessments = path.join(origin, 'courseInstances', 'Fa18', 'assessments');
        const original = await fs.readJson(path.join(assessments, 'HW1', 'infoAssessment.json'));
        await fs.outputJson(path.join(assessments, 'HW2', 'infoAssessment.json'), {
          ...original,
          uuid: randomUUID(),
          title: 'Another assessment',
          number: '2',
        });
      },
    });
    await helperServer.before(courseRepo.courseLiveDir)();
    await updateCourseRepository({ courseId: '1', repository: courseRepo.courseOriginDir });
  });

  afterAll(async () => {
    await helperServer.after();
    await fs.remove(courseRepo.baseDir);
  });

  test.each([
    { name: 'only the title', changeNumber: false, fullSyncs: 0 },
    { name: 'the title and number', changeNumber: true, fullSyncs: 1 },
    { name: 'the title in the file editor', changeNumber: false, fullSyncs: 0, fileEditor: true },
  ])(
    'saves $name using the expected sync scope',
    async ({ changeNumber, fullSyncs, fileEditor }) => {
      await withConfig(
        {
          fileEditorUseGit: true,
          chunksGenerator: true,
          checkSharingOnSync: true,
          features: { 'partial-course-sync': true, 'question-sharing': true },
        },
        async () => {
          const user = await getConfiguredUser();
          const course = await selectCourseById('1');
          const { jobPromise } = await pullAndUpdateCourse({
            course,
            userId: user.id,
            authnUserId: user.id,
          });
          await jobPromise;
          const target = await selectAssessmentByShortName({
            course_instance_id: '1',
            short_name: 'HW1',
          });
          const other = await selectAssessmentByShortName({
            course_instance_id: '1',
            short_name: 'HW2',
          });
          const infoPath = path.join(assessmentLiveDir(), 'HW1', 'infoAssessment.json');
          const original = await fs.readJson(infoPath);
          const client = await createTrpcClient(target.id);
          const title = `Title changed ${original.title}`;
          const number = changeNumber ? '9' : original.number;

          const load = vi.spyOn(courseDB, 'loadFullCourse');
          const prepareChunks = vi.spyOn(chunks, 'prepareChunksForCourse');
          try {
            if (fileEditor) {
              const relPath = path.relative(courseRepo.courseLiveDir, infoPath);
              const editPath = `/pl/course_instance/1/instructor/assessment/${target.id}/file_edit/${encodePath(relPath)}`;
              const response = await fetch(siteUrl + editPath, {
                method: 'POST',
                body: new URLSearchParams({
                  __action: 'save_and_sync',
                  __csrf_token: generatePrefixCsrfToken(
                    { url: editPath, authn_user_id: user.id },
                    config.secretKey,
                  ),
                  file_edit_orig_hash: computeFileContentHash(await fs.readFile(infoPath, 'utf8')),
                  file_edit_contents: b64EncodeUnicode(JSON.stringify({ ...original, title })),
                }),
              });
              assert.isTrue(response.ok);
            } else {
              await client.assessmentSettings.updateAssessment.mutate({
                ...defaultMutationFields,
                short_name: 'HW1',
                title,
                set: original.set,
                number,
                module: 'Default',
                origHash: await getOrigHash(infoPath),
              });
            }
            expect(load).toHaveBeenCalledTimes(fullSyncs);
            expect(prepareChunks).toHaveBeenCalledTimes(fullSyncs);
          } finally {
            load.mockRestore();
            prepareChunks.mockRestore();
          }

          const processed = await selectCourseById('1');
          assert.equal(
            processed.commit_hash,
            await getCourseCommitHash(courseRepo.courseOriginDir),
          );
          const remoteFile = path.join(
            courseRepo.courseOriginDir,
            path.relative(courseRepo.courseLiveDir, infoPath),
          );
          assert.deepEqual(await fs.readJson(remoteFile), { ...original, title, number });
          const updated = await selectAssessmentById(target.id);
          assert.equal(updated.title, title);
          assert.equal(updated.number, number);
          assert.equal(updated.order_by, changeNumber ? other.order_by : target.order_by);
          assert.deepEqual(await selectAssessmentById(other.id), {
            ...other,
            order_by: changeNumber ? target.order_by : other.order_by,
          });
        },
      );
    },
  );
});
