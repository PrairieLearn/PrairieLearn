import { randomUUID } from 'node:crypto';
import * as path from 'path';

import { execa } from 'execa';
import fs from 'fs-extra';
import { afterAll, assert, beforeAll, describe, expect, test, vi } from 'vitest';
import { z } from 'zod';

import { execute, loadSqlEquiv, queryRow } from '@prairielearn/postgres';
import { generatePrefixCsrfToken } from '@prairielearn/signed-token';
import { getAppError } from '@prairielearn/trpc/client';

import { makeAssessmentInstance } from '../lib/assessment.js';
import { b64EncodeUnicode } from '../lib/base64-util.js';
import * as chunks from '../lib/chunks.js';
import { getAssessmentTrpcUrl } from '../lib/client/url.js';
import { config } from '../lib/config.js';
import { pullAndUpdateCourse } from '../lib/course.js';
import { type Assessment, AssessmentSchema, type Chunk } from '../lib/db-types.js';
import {
  computeFileContentHash,
  computeScopedJsonHash,
  getOriginalHash,
} from '../lib/editorUtil.js';
import { features } from '../lib/features/index.js';
import { TEST_COURSE_PATH } from '../lib/paths.js';
import { encodePath } from '../lib/uri-util.js';
import { selectAccessControlRules } from '../models/assessment-access-control-rules.js';
import { selectAssessmentInstanceById } from '../models/assessment-instance.js';
import { selectAssessmentModulesForCourse } from '../models/assessment-module.js';
import { selectAssessmentQuestionByQuestionId } from '../models/assessment-question.js';
import { selectAssessmentSetsForCourse } from '../models/assessment-set.js';
import {
  selectAssessmentById,
  selectAssessmentByShortName,
  selectAssessmentToolDefaults,
  selectOptionalAssessmentByShortName,
  selectZoneToolOverrides,
} from '../models/assessment.js';
import {
  selectCourseInstanceById,
  selectCourseInstanceByShortName,
} from '../models/course-instances.js';
import { insertCoursePermissionsByUserUid } from '../models/course-permissions.js';
import { getCourseCommitHash, selectCourseById } from '../models/course.js';
import {
  selectGroupConfigForAssessment,
  selectGroupRoleNamesForAssessment,
} from '../models/group.js';
import { selectQuestionByQid } from '../models/question.js';
import { type AssessmentJsonInput } from '../schemas/infoAssessment.js';
import * as assessmentSync from '../sync/assessmentSync.js';
import * as courseDB from '../sync/course-db.js';
import * as syncFromDisk from '../sync/syncFromDisk.js';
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
import { assertSnapshotsMatch, captureDatabaseSnapshot } from './sync/util.js';
import { getConfiguredUser, getOrCreateUser, withUser } from './utils/auth.js';
import { withConfig } from './utils/config.js';
import { createEnrollment } from './utils/enrollment-identity.js';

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

describe('Partial sync of Assessment Settings', { concurrent: false }, () => {
  const infoFile = 'courseInstances/Fa18/assessments/HW1/infoAssessment.json';
  const assetPath = 'clientFilesAssessment/formulas.pdf';
  const examplePath = 'clientFilesAssessment/examples/infoAssessment.json';
  const example = { title: 'Example assessment' };
  const fixturePdf = path.join(
    TEST_COURSE_PATH,
    'courseInstances/Sp15/assessments/exam1-automaticTestSuite',
    assetPath,
  );

  beforeAll(async () => {
    courseRepo = await createCourseRepoFixture({
      populateOrigin: async (origin) => {
        await fs.copy(courseTemplateDir, origin);
        const courseInfo = path.join(origin, 'infoCourse.json');
        await fs.writeJson(courseInfo, {
          ...(await fs.readJson(courseInfo)),
          assessmentSets: [
            { name: 'Homework', abbreviation: 'HW', heading: 'Homework', color: 'blue1' },
            { name: 'Practice Quiz', abbreviation: 'PQ', heading: 'Practice', color: 'green1' },
          ],
          assessmentModules: [{ name: 'Module2', heading: 'Second module' }],
        });
        const question = await fs.readJson(path.join(origin, 'questions/test/question/info.json'));
        await fs.outputJson(path.join(origin, 'questions/overridden/info.json'), {
          ...question,
          uuid: randomUUID(),
        });
        const infoPath = path.join(origin, infoFile);
        const original = await fs.readJson(infoPath);
        await fs.writeJson(infoPath, {
          ...original,
          showQuestionTitles: false,
          zones: [
            ...original.zones,
            {
              gradeRateMinutes: 3,
              tools: { calculator: { enabled: true, type: 'scientific' } },
              questions: [{ id: 'overridden', points: 5 }],
            },
          ],
        });
        await fs.outputJson(
          path.join(origin, 'courseInstances/Fa18/assessments/HW2/infoAssessment.json'),
          {
            ...original,
            uuid: randomUUID(),
            title: 'Another assessment',
            number: '2',
          },
        );
        await fs.outputJson(path.join(origin, 'courseInstances/Z-other/infoCourseInstance.json'), {
          ...(await fs.readJson(path.join(origin, 'courseInstances/Fa18/infoCourseInstance.json'))),
          uuid: randomUUID(),
        });
        await fs.outputJson(
          path.join(origin, 'courseInstances/Z-other/assessments/HW1/infoAssessment.json'),
          {
            ...original,
            uuid: randomUUID(),
          },
        );
        await fs.copy(
          fixturePdf,
          path.join(origin, 'courseInstances/Fa18/assessments/HW2', assetPath),
        );
        await fs.outputJson(
          path.join(origin, 'courseInstances/Fa18/assessments/HW2', examplePath),
          example,
        );
        await fs.copy(
          fixturePdf,
          path.join(origin, 'courseInstances/Z-other/assessments/HW1', assetPath),
        );
      },
    });
    await helperServer.before(courseRepo.courseLiveDir)();
    await updateCourseRepository({ courseId: '1', repository: courseRepo.courseOriginDir });
  });

  afterAll(async () => {
    await helperServer.after();
    await fs.remove(courseRepo.baseDir);
  });

  async function pull() {
    const user = await getConfiguredUser();
    const { jobPromise } = await pullAndUpdateCourse({
      course: await selectCourseById('1'),
      userId: user.id,
      authnUserId: user.id,
    });
    await jobPromise;
  }

  async function withSettingsSync(run: () => Promise<void>) {
    await withConfig(
      {
        fileEditorUseGit: true,
        chunksGenerator: true,
        checkSharingOnSync: true,
        features: { 'partial-course-sync': true, 'question-sharing': true },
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

  type UpdateInput = Parameters<
    Awaited<ReturnType<typeof createTrpcClient>>['assessmentSettings']['updateAssessment']['mutate']
  >[0];

  async function saveSettings(assessmentId: string, updates: Partial<UpdateInput>) {
    const infoPath = path.join(courseRepo.courseLiveDir, infoFile);
    const current: AssessmentJsonInput = await fs.readJson(infoPath);
    const client = await createTrpcClient(assessmentId);
    await client.assessmentSettings.updateAssessment.mutate({
      ...defaultMutationFields,
      short_name: 'HW1',
      title: current.title,
      set: current.set,
      number: current.number,
      module: current.module ?? 'Default',
      text: current.text,
      showQuestionTitles: current.showQuestionTitles,
      grade_rate_minutes: current.gradeRateMinutes ?? null,
      tools: current.tools?.calculator
        ? { calculator: current.tools.calculator.enabled }
        : undefined,
      calculatorType: current.tools?.calculator?.type,
      origHash: await getOrigHash(infoPath),
      ...updates,
    });
    assert.equal(
      (await selectCourseById('1')).commit_hash,
      await getCourseCommitHash(courseRepo.courseOriginDir),
    );
  }

  async function expectFullSyncNoop(assessmentId: string) {
    const readState = async () => {
      const assessment = await selectAssessmentById(assessmentId);
      const groupConfig = await selectGroupConfigForAssessment(assessmentId);
      return {
        ...(await captureDatabaseSnapshot()),
        tools: await selectAssessmentToolDefaults({ assessment_id: assessmentId }),
        zoneTools: await selectZoneToolOverrides({ assessment_id: assessmentId }),
        chunks: await chunks.selectChunksForCourse('1'),
        accessRules: await selectAccessControlRules(assessment, [
          'none',
          'student_label',
          'enrollment',
        ]),
        groupConfig: groupConfig ? [groupConfig] : [],
        groupRoles: await selectGroupRoleNamesForAssessment(assessmentId),
      };
    };

    const afterSave = await readState();
    await pull();
    assertSnapshotsMatch(afterSave, await readState());
  }

  async function postForm(
    urlPath: string,
    fields: Record<string, string>,
    redirect: RequestRedirect = 'manual',
  ) {
    const user = await getConfiguredUser();
    return await fetch(siteUrl + urlPath, {
      method: 'POST',
      redirect,
      body: new URLSearchParams({
        ...fields,
        __csrf_token: generatePrefixCsrfToken(
          { url: urlPath, authn_user_id: user.id },
          config.secretKey,
        ),
      }),
    });
  }

  async function postFileEdit(urlPath: string, original: string, updated: unknown) {
    const response = await postForm(
      urlPath,
      {
        __action: 'save_and_sync',
        file_edit_orig_hash: computeFileContentHash(original),
        file_edit_contents: b64EncodeUnicode(JSON.stringify(updated)),
      },
      'follow',
    );
    assert.isTrue(response.ok);
    return response;
  }

  async function saveAssessmentFile(
    assessmentId: string,
    update: (info: AssessmentJsonInput) => AssessmentJsonInput,
    file = infoFile,
    courseInstanceId = '1',
  ) {
    const original = await fs.readFile(path.join(courseRepo.courseLiveDir, file), 'utf8');
    const editPath = `/pl/course_instance/${courseInstanceId}/instructor/assessment/${assessmentId}/file_edit/${encodePath(file)}`;
    return await postFileEdit(editPath, original, update(JSON.parse(original)));
  }

  async function getTarget() {
    return await selectAssessmentByShortName({ course_instance_id: '1', short_name: 'HW1' });
  }

  async function getLink(assessmentId: string, qid: string) {
    const question = await selectQuestionByQid({ course_id: '1', qid });
    return await selectAssessmentQuestionByQuestionId({
      assessment_id: assessmentId,
      question_id: question.id,
    });
  }

  async function startAssessmentInstance(assessment: Assessment, userId: string) {
    return await makeAssessmentInstance({
      assessment,
      user_id: userId,
      authn_user_id: userId,
      mode: 'Public',
      time_limit_min: null,
      date: new Date(),
      client_fingerprint_id: null,
    });
  }

  async function addAssessment(assessmentShortName: string, module?: string) {
    const response = await postForm('/pl/course_instance/1/instructor/instance_admin/assessments', {
      __action: 'add_assessment',
      short_name: assessmentShortName,
      title: assessmentShortName,
      ...(module && { module }),
      type: 'Homework',
      set: 'Homework',
    });
    assert.equal(response.status, 302);
    return await selectAssessmentByShortName({
      course_instance_id: '1',
      short_name: assessmentShortName,
    });
  }

  async function copyAssessment(sourceId: string, assessmentShortName: string) {
    const client = await createTrpcClient(sourceId);
    return await client.assessmentSettings.copyAssessment.mutate({
      short_name: assessmentShortName,
      title: 'Copied homework',
      number: '50',
      set: 'Homework',
    });
  }

  function chunkForAssessment(courseChunks: Chunk[], assessmentId: string) {
    const chunk = courseChunks.find(({ assessment_id }) => assessment_id === assessmentId);
    assert.isDefined(chunk);
    return chunk;
  }

  async function editClientFile({
    assessmentId,
    assessmentShortName,
    courseInstanceId = '1',
    shortName = 'Fa18',
    contents,
  }: {
    assessmentId: string;
    assessmentShortName: string;
    courseInstanceId?: string;
    shortName?: string;
    contents?: Buffer;
  }) {
    const user = await getConfiguredUser();
    const url = `/pl/course_instance/${courseInstanceId}/instructor/assessment/${assessmentId}/file_view`;
    const body = new FormData();
    body.set('__action', contents ? 'upload_file' : 'delete_file');
    body.set(
      '__csrf_token',
      generatePrefixCsrfToken({ url, authn_user_id: user.id }, config.secretKey),
    );
    body.set(
      'file_path',
      path.join('courseInstances', shortName, 'assessments', assessmentShortName, assetPath),
    );
    if (contents) body.set('files', new Blob([Buffer.from(contents)]), path.basename(assetPath));
    return await fetch(siteUrl + url, { method: 'POST', body, redirect: 'manual' });
  }

  function fetchClientFile(assessmentId: string, courseInstanceId = '1', file = assetPath) {
    return withConfig(
      { chunksConsumer: true, chunksConsumerDirectory: path.join(courseRepo.baseDir, 'runtime') },
      () =>
        fetch(
          `${siteUrl}/pl/course_instance/${courseInstanceId}/instructor/assessment/${assessmentId}/${file}`,
        ),
    );
  }

  test('saves the assessment title through the file editor without loading the course', async () => {
    await withSettingsSync(async () => {
      const target = await getTarget();
      const title = 'Title saved in the file editor';
      const load = vi.spyOn(courseDB, 'loadFullCourse');
      await saveAssessmentFile(target.id, (info) => ({ ...info, title }));
      assert.equal((await selectAssessmentById(target.id)).title, title);
      assert.equal(
        (await selectCourseById('1')).commit_hash,
        await getCourseCommitHash(courseRepo.courseOriginDir),
      );
      expect(load).not.toHaveBeenCalled();
    });
  });

  test('saves descriptive settings and omits the type default from the course file', async () => {
    await withSettingsSync(async () => {
      const target = await getTarget();
      const sibling = await selectAssessmentByShortName({
        course_instance_id: '1',
        short_name: 'HW2',
      });
      const before = await getLink(target.id, 'test/question');
      const load = vi.spyOn(courseDB, 'loadFullCourse');
      const prepareChunks = vi.spyOn(chunks, 'prepareChunksForCourse');
      await saveSettings(target.id, {
        text: 'Instructions',
        showQuestionTitles: true,
      });
      expect(load).not.toHaveBeenCalled();
      expect(prepareChunks).not.toHaveBeenCalled();
      const updated = await selectAssessmentById(target.id);
      assert.equal(updated.text, 'Instructions');
      assert.isTrue(updated.show_question_titles);
      const remote: AssessmentJsonInput = await fs.readJson(
        path.join(courseRepo.courseOriginDir, infoFile),
      );
      assert.isUndefined(remote.showQuestionTitles);
      assert.deepEqual(await selectAssessmentById(sibling.id), sibling);
      assert.deepEqual(await getLink(target.id, 'test/question'), before);
      await expectFullSyncNoop(target.id);
    });
  });

  test('syncs tools and inherited settings while preserving explicit zone overrides', async () => {
    await withSettingsSync(async () => {
      const target = await getTarget();
      const inherited = await getLink(target.id, 'test/question');
      const overridden = await getLink(target.id, 'overridden');
      const zoneTools = await selectZoneToolOverrides({ assessment_id: target.id });
      const load = vi.spyOn(courseDB, 'loadFullCourse');
      await saveSettings(target.id, { grade_rate_minutes: 10, tools: { calculator: true } });
      expect(load).not.toHaveBeenCalled();
      const afterInherited = await getLink(target.id, 'test/question');
      const afterOverridden = await getLink(target.id, 'overridden');
      assert.equal(afterInherited.id, inherited.id);
      assert.equal(afterInherited.grade_rate_minutes, 10);
      assert.deepEqual(afterOverridden, overridden);
      const tools = await selectAssessmentToolDefaults({ assessment_id: target.id });
      assert.lengthOf(tools, 1);
      assert.isTrue(tools[0].enabled);
      assert.deepEqual(await selectZoneToolOverrides({ assessment_id: target.id }), zoneTools);

      await expectFullSyncNoop(target.id);
    });
  });

  test('converts Homework and Exam without rebuilding unrelated assessments', async () => {
    await withSettingsSync(async () => {
      const target = await getTarget();
      const before = await getLink(target.id, 'test/question');
      const other = await selectAssessmentByShortName({
        course_instance_id: '1',
        short_name: 'HW2',
      });
      const infoPath = path.join(courseRepo.courseLiveDir, infoFile);
      const client = await createTrpcClient(target.id);
      const load = vi.spyOn(courseDB, 'loadFullCourse');

      for (const newType of ['Exam', 'Homework'] as const) {
        await client.assessmentSettings.changeAssessmentType.mutate({
          newType,
          origHash: await getOrigHash(infoPath),
        });
        expect(load).not.toHaveBeenCalled();
        const assessment = await selectAssessmentById(target.id);
        assert.equal(assessment.type, newType);
        assert.equal(assessment.shuffle_questions, newType === 'Exam');
        const link = await getLink(target.id, 'test/question');
        assert.equal(link.id, before.id);
        const info = await fs.readJson(path.join(courseRepo.courseOriginDir, infoFile));
        assert.equal(info.type, newType);
        assert.deepEqual(link.points_list, newType === 'Exam' ? [10] : null);

        await expectFullSyncNoop(target.id);
        load.mockClear();
      }
      assert.deepEqual(await selectAssessmentById(other.id), other);
    });
  });

  test('blocks type changes in Settings and the file editor after a student starts, with partial sync on or off', async () => {
    await withSettingsSync(async () => {
      const assessmentShortName = 'unit/clientFilesAssessment/HW1';
      const { assessmentId } = await copyAssessment((await getTarget()).id, assessmentShortName);
      const assessment = await selectAssessmentById(assessmentId);
      const student = await getOrCreateUser({
        uid: 'type-change-student@example.com',
        name: 'Student',
        uin: null,
      });
      await startAssessmentInstance(assessment, student.id);
      const file = `courseInstances/Fa18/assessments/${assessmentShortName}/infoAssessment.json`;
      const liveFile = path.join(courseRepo.courseLiveDir, file);
      const origHash = await getOrigHash(liveFile);
      const revision = await getCourseCommitHash(courseRepo.courseOriginDir);
      const client = await createTrpcClient(assessmentId);

      for (const { partialSync, fileEditorUseGit } of [
        { partialSync: true, fileEditorUseGit: true },
        { partialSync: false, fileEditorUseGit: true },
        { partialSync: false, fileEditorUseGit: false },
      ]) {
        await withConfig(
          {
            fileEditorUseGit,
            features: { ...config.features, 'partial-course-sync': partialSync },
          },
          async () => {
            await expect(
              client.assessmentSettings.changeAssessmentType.mutate({
                newType: 'Exam',
                origHash,
              }),
            ).rejects.toThrow('student instances already exist');
            const response = await saveAssessmentFile(
              assessmentId,
              (info) => ({ ...info, type: 'Exam', title: 'Change type and title' }),
              file,
            );
            assert.include(await response.text(), 'student instances already exist');
            assert.equal(await getOrigHash(liveFile), origHash);
            assert.equal(await getCourseCommitHash(courseRepo.courseOriginDir), revision);
            assert.equal((await selectAssessmentById(assessmentId)).type, 'Homework');
          },
        );
      }
    });
  });

  test('finishes the conversion with full sync when the first student starts after the push', async () => {
    await withSettingsSync(async () => {
      const target = await selectAssessmentByShortName({
        course_instance_id: '1',
        short_name: 'HW2',
      });
      const infoPath = path.join(assessmentLiveDir(), 'HW2', 'infoAssessment.json');
      const client = await createTrpcClient(target.id);
      const student = await getOrCreateUser({
        uid: 'student@example.com',
        name: 'Student',
        uin: null,
      });
      const load = vi.spyOn(courseDB, 'loadFullCourse');
      const plan = assessmentSync.getAssessmentSyncPlan;
      let instanceId!: string;
      vi.spyOn(assessmentSync, 'getAssessmentSyncPlan').mockImplementationOnce(async (options) => {
        assert.equal(await getCourseCommitHash(courseRepo.courseOriginDir), options.newHash);
        instanceId = await startAssessmentInstance(target, student.id);
        return plan(options);
      });

      await client.assessmentSettings.changeAssessmentType.mutate({
        newType: 'Exam',
        origHash: await getOrigHash(infoPath),
      });

      expect(load).toHaveBeenCalledOnce();
      assert.equal((await selectAssessmentById(target.id)).type, 'Exam');
      assert.equal(
        (await selectCourseById('1')).commit_hash,
        await getCourseCommitHash(courseRepo.courseOriginDir),
      );
      expect(await selectAssessmentInstanceById(instanceId)).toMatchObject({
        assessment_id: target.id,
        user_id: student.id,
        date_limit: null,
      });
    });
  });

  test('moves to an existing set and module and updates assessment order', async () => {
    await withSettingsSync(async () => {
      const target = await getTarget();
      const other = await selectAssessmentByShortName({
        course_instance_id: '1',
        short_name: 'HW2',
      });
      const load = vi.spyOn(courseDB, 'loadFullCourse');
      await saveSettings(target.id, { number: '9', set: 'Practice Quiz', module: 'Module2' });
      expect(load).not.toHaveBeenCalled();
      const updated = await selectAssessmentById(target.id);
      expect(await fs.readJson(path.join(courseRepo.courseOriginDir, infoFile))).toMatchObject({
        number: '9',
        set: 'Practice Quiz',
        module: 'Module2',
      });
      assert.equal(updated.order_by, other.order_by);
      assert.equal((await selectAssessmentById(other.id)).order_by, target.order_by);
      await expectFullSyncNoop(target.id);
    });
  });

  test('uses full sync when moving the last assessment out of a built-in set', async () => {
    await withSettingsSync(async () => {
      const target = await getTarget();
      await saveSettings(target.id, { set: 'Quiz' });
      const quiz = (await selectAssessmentSetsForCourse('1')).find(({ name }) => name === 'Quiz')!;
      assert.isFalse(quiz.implicit);
      const load = vi.spyOn(courseDB, 'loadFullCourse');

      await saveSettings(target.id, { set: 'Practice Quiz' });

      expect(load).toHaveBeenCalledOnce();
      assert.notInclude(
        (await selectAssessmentSetsForCourse('1')).map(({ name }) => name),
        'Quiz',
      );
    });
  });

  test('syncs modern access rules for only the edited assessment', async () => {
    await withSettingsSync(async () => {
      const target = await getTarget();
      const other = await selectAssessmentByShortName({
        course_instance_id: '1',
        short_name: 'HW2',
      });
      const otherRules = await selectAccessControlRules(other, ['none']);
      const infoPath = path.join(courseRepo.courseLiveDir, infoFile);
      const client = await createTrpcClient(target.id);
      const load = vi.spyOn(courseDB, 'loadFullCourse');
      await client.accessControl.saveAllRules.mutate({
        origHash: await computeScopedJsonHash<AssessmentJsonInput>(
          infoPath,
          (json) => json.accessControl ?? [],
        ),
        rules: [{ beforeRelease: { listed: true } }],
      });
      expect(load).not.toHaveBeenCalled();
      const rules = await selectAccessControlRules(target, ['none']);
      assert.isTrue(rules[0].beforeRelease?.listed);
      assert.deepEqual(await selectAccessControlRules(other, ['none']), otherRules);
      await expectFullSyncNoop(target.id);
    });
  });

  test('migrates one assessment from legacy access rules to modern access control', async () => {
    await withSettingsSync(async () => {
      const target = await selectAssessmentByShortName({
        course_instance_id: '1',
        short_name: 'HW2',
      });
      const relPath = 'courseInstances/Fa18/assessments/HW2/infoAssessment.json';
      const remotePath = path.join(courseRepo.courseOriginDir, relPath);
      const current: AssessmentJsonInput = await fs.readJson(remotePath);
      delete current.accessControl;
      current.allowAccess = [{ credit: 100, startDate: '2000-01-01T00:00:00' }];
      await fs.writeJson(remotePath, current);
      await commitOriginAndSync(courseRepo, 'Set legacy assessment access rules', [relPath]);
      await pull();
      assert.isFalse((await selectAssessmentById(target.id)).modern_access_control);
      const accessPath = `/pl/course_instance/1/instructor/assessment/${target.id}/access`;
      const load = vi.spyOn(courseDB, 'loadFullCourse');
      const response = await postForm(accessPath, {
        __action: 'migrate_access_control',
        orig_hash: (await getOriginalHash(path.join(courseRepo.courseLiveDir, relPath))) ?? '',
        migrate_strategy: 'clear',
      });
      assert.equal(response.status, 302);
      const updated = await selectAssessmentById(target.id);
      assert.isTrue(updated.modern_access_control);
      assert.lengthOf(await selectAccessControlRules(updated, ['none']), 1);
      expect(load).not.toHaveBeenCalled();
      await expectFullSyncNoop(target.id);
    });
  });

  test('syncs group size changes from both editors and preserves roles and question links', async () => {
    await withSettingsSync(async () => {
      const target = await getTarget();
      const before = await getLink(target.id, 'test/question');
      const client = await createTrpcClient(target.id);
      const load = vi.spyOn(courseDB, 'loadFullCourse');
      const enabled = await client.assessmentGroups.enableGroupWork.mutate({ origHash: null });
      assert.isTrue((await selectAssessmentById(target.id)).group_work);
      const updated = await client.assessmentGroups.updateGroupConfig.mutate({
        origHash: enabled.origHash,
        canCreateGroup: true,
        canJoinGroup: false,
        canLeaveGroup: false,
        canNameGroup: false,
        minMembers: 1,
        maxMembers: 4,
        roles: [
          {
            name: 'Editor',
            origName: null,
            minAssignees: 1,
            maxAssignees: 1,
            canAssignRoles: true,
            canView: true,
            canSubmit: true,
          },
        ],
      });
      const fromGroups = await selectGroupConfigForAssessment(target.id);
      assert.equal(fromGroups?.maximum, 4);

      const saveMaximumInFile = (maxMembers: number) =>
        saveAssessmentFile(target.id, (info) => ({
          ...info,
          groups: { ...info.groups, maxMembers },
        }));
      await saveMaximumInFile(3);
      assert.equal((await selectGroupConfigForAssessment(target.id))?.maximum, 3);
      await saveMaximumInFile(4);
      assert.deepEqual(await selectGroupConfigForAssessment(target.id), fromGroups);
      assert.deepEqual(await selectGroupRoleNamesForAssessment(target.id), ['Editor']);
      assert.equal((await getLink(target.id, 'test/question')).id, before.id);
      expect(load).not.toHaveBeenCalled();

      await expectFullSyncNoop(target.id);
      load.mockClear();
      await client.assessmentGroups.disableGroupWork.mutate({ origHash: updated.origHash });
      assert.isNull(await selectGroupConfigForAssessment(target.id));
      assert.deepEqual(await getLink(target.id, 'test/question'), before);
      expect(load).not.toHaveBeenCalled();
    });
  });

  test('publishes and unpublishes assessment source with the existing sharing checks', async () => {
    await withSettingsSync(async () => {
      const files = ['questions/test/question/info.json', 'questions/overridden/info.json'];
      for (const file of files) {
        const absPath = path.join(courseRepo.courseOriginDir, file);
        await fs.writeJson(absPath, { ...(await fs.readJson(absPath)), shareSourcePublicly: true });
      }
      await commitOriginAndSync(courseRepo, 'Share questions for assessment sharing test', files);
      await pull();
      const target = await getTarget();
      const full = vi.spyOn(syncFromDisk, 'syncDiskToSqlWithLock');
      await saveSettings(target.id, { share_source_publicly: true });
      assert.isTrue((await selectAssessmentById(target.id)).share_source_publicly);
      await saveSettings(target.id, { share_source_publicly: false });
      assert.isFalse((await selectAssessmentById(target.id)).share_source_publicly);
      assert.equal(full.mock.calls.length, 0);
      await expectFullSyncNoop(target.id);
    });
  });

  test('creates an assessment without loading the course', async () => {
    await withSettingsSync(async () => {
      const load = vi.spyOn(courseDB, 'loadFullCourse');
      const added = await addAssessment('NewHW');
      expect(load).not.toHaveBeenCalled();
      assert.isNotNull(added.assessment_module_id);
      await expectFullSyncNoop(added.id);
    });
  });

  test('copies and renames an assessment with client files without loading the course', async () => {
    await withSettingsSync(async () => {
      const source = await selectAssessmentByShortName({
        course_instance_id: '1',
        short_name: 'HW2',
      });
      const sourceLink = await getLink(source.id, 'test/question');
      const load = vi.spyOn(courseDB, 'loadFullCourse');
      const otherInstance = await selectCourseInstanceByShortName({
        course: await selectCourseById('1'),
        shortName: 'Z-other',
      });
      const other = await selectAssessmentByShortName({
        course_instance_id: otherInstance.id,
        short_name: 'HW1',
      });
      const beforeChunks = await chunks.selectChunksForCourse('1');
      assert.include(
        beforeChunks.map(({ assessment_id }) => assessment_id),
        other.id,
      );
      const sourceChunk = chunkForAssessment(beforeChunks, source.id);
      const copiedShortName = 'library/clientFilesAssessment/CopiedHW';
      const { assessmentId } = await copyAssessment(source.id, copiedShortName);
      const copy = await selectAssessmentById(assessmentId);
      assert.notEqual(copy.uuid, source.uuid);
      const copiedLink = await getLink(copy.id, 'test/question');
      assert.notEqual(copiedLink.id, sourceLink.id);

      const copyChunks = await chunks.selectChunksForCourse('1');
      const copyChunk = chunkForAssessment(copyChunks, copy.id);
      assert.notEqual(copyChunk.uuid, sourceChunk.uuid);
      assert.sameDeepMembers(
        copyChunks.filter(({ assessment_id }) => assessment_id !== copy.id),
        beforeChunks,
      );

      const pdf = await fs.readFile(fixturePdf);
      const assertServesClientFiles = async (id: string) => {
        const response = await fetchClientFile(id);
        assert.equal(response.status, 200);
        assert.deepEqual(Buffer.from(await response.arrayBuffer()), pdf);
        const exampleResponse = await fetchClientFile(id, '1', examplePath);
        assert.equal(exampleResponse.status, 200);
        assert.deepEqual(await exampleResponse.json(), example);
      };
      await assertServesClientFiles(source.id);
      await assertServesClientFiles(copy.id);
      expect(load).not.toHaveBeenCalled();
      await expectFullSyncNoop(copy.id);
      load.mockClear();

      const copyPath = path.join(assessmentLiveDir(), copiedShortName, 'infoAssessment.json');
      const info: AssessmentJsonInput = await fs.readJson(copyPath);
      const copyClient = await createTrpcClient(copy.id);
      await copyClient.assessmentSettings.updateAssessment.mutate({
        ...defaultMutationFields,
        shuffle_questions: copy.shuffle_questions ?? copy.type === 'Exam',
        short_name: 'RenamedHW',
        title: info.title,
        number: info.number,
        set: info.set,
        module: info.module ?? 'Default',
        origHash: await getOrigHash(copyPath),
      });
      const renamed = await selectAssessmentById(copy.id);
      assert.equal(renamed.short_name, 'RenamedHW');
      assert.equal(renamed.uuid, copy.uuid);
      assert.deepEqual(await getLink(copy.id, 'test/question'), copiedLink);
      const renameChunks = await chunks.selectChunksForCourse('1');
      const renameChunk = chunkForAssessment(renameChunks, copy.id);
      assert.notEqual(renameChunk.uuid, copyChunk.uuid);
      assert.sameDeepMembers(
        renameChunks.filter(({ assessment_id }) => assessment_id !== copy.id),
        beforeChunks,
      );
      await assertServesClientFiles(copy.id);
      assert.equal(
        (await selectCourseById('1')).commit_hash,
        await getCourseCommitHash(courseRepo.courseOriginDir),
      );
      expect(load).not.toHaveBeenCalled();
      await expectFullSyncNoop(renamed.id);
    });
  });

  test('falls back on an assessment client file save only for its own sync error', async () => {
    await withSettingsSync(async () => {
      const bad = await getTarget();
      const good = await selectAssessmentByShortName({
        course_instance_id: '1',
        short_name: 'HW2',
      });
      const file = path.join(courseRepo.courseOriginDir, infoFile);
      const original = await fs.readFile(file);
      const cwd = courseRepo.courseOriginDir;
      try {
        await fs.writeJson(file, { ...JSON.parse(original.toString()), title: 123 });
        await execa('git', ['commit', '-am', 'Introduce an invalid assessment title'], { cwd });
        await pull();
        const { sync_errors } = await selectAssessmentById(bad.id);
        assert.include(sync_errors, 'title');
        const load = vi.spyOn(courseDB, 'loadFullCourse');

        const contents = Buffer.from('updated assessment resource');
        const unrelated = await editClientFile({
          assessmentId: good.id,
          assessmentShortName: 'HW2',
          contents,
        });
        assert.include(unrelated.headers.get('location'), '/file_view');
        expect(load).not.toHaveBeenCalled();
        assert.equal((await selectAssessmentById(bad.id)).sync_errors, sync_errors);

        const target = await editClientFile({
          assessmentId: bad.id,
          assessmentShortName: 'HW1',
          contents,
        });
        assert.include(target.headers.get('location'), '/edit_error/');
        expect(load).toHaveBeenCalled();
        assert.equal((await selectAssessmentById(bad.id)).sync_errors, sync_errors);
        assert.deepEqual(
          await fs.readFile(path.join(cwd, path.dirname(infoFile), assetPath)),
          contents,
        );
      } finally {
        await fs.writeFile(file, original);
        await execa('git', ['commit', '-am', 'Restore the valid assessment title'], { cwd });
        await pull();
      }
    });
  });

  test('replaces an assessment client file without loading the course', async () => {
    await withSettingsSync(async () => {
      const target = await selectAssessmentByShortName({
        course_instance_id: '1',
        short_name: 'HW2',
      });
      const before = await chunks.selectChunksForCourse('1');
      const beforeChunk = chunkForAssessment(before, target.id);
      const contents = Buffer.concat([await fs.readFile(fixturePdf), Buffer.from('\n% updated\n')]);
      const load = vi.spyOn(courseDB, 'loadFullCourse');

      const result = await editClientFile({
        assessmentId: target.id,
        assessmentShortName: 'HW2',
        contents,
      });

      assert.equal(result.status, 302);
      assert.include(result.headers.get('location'), '/file_view');
      expect(load).not.toHaveBeenCalled();
      assert.equal(
        (await selectCourseById('1')).commit_hash,
        await getCourseCommitHash(courseRepo.courseOriginDir),
      );
      const after = await chunks.selectChunksForCourse('1');
      const afterChunk = chunkForAssessment(after, target.id);
      assert.notEqual(afterChunk.uuid, beforeChunk.uuid);
      assert.sameDeepMembers(
        after.filter(({ assessment_id }) => assessment_id !== target.id),
        before.filter(({ assessment_id }) => assessment_id !== target.id),
      );
      const response = await fetchClientFile(target.id);
      assert.equal(response.status, 200);
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), contents);
      assert.deepEqual(await selectAssessmentById(target.id), target);
    });
  });

  test('deactivates the assessment chunk when its last client file is deleted', async () => {
    await withSettingsSync(async () => {
      const instance = await selectCourseInstanceByShortName({
        course: await selectCourseById('1'),
        shortName: 'Z-other',
      });
      const target = await selectAssessmentByShortName({
        course_instance_id: instance.id,
        short_name: 'HW1',
      });
      const before = await chunks.selectChunksForCourse('1');
      assert.isTrue(before.some(({ assessment_id }) => assessment_id === target.id));
      const original = await fetchClientFile(target.id, instance.id);
      assert.equal(original.status, 200);
      await original.arrayBuffer();
      const load = vi.spyOn(courseDB, 'loadFullCourse');

      const result = await editClientFile({
        assessmentId: target.id,
        assessmentShortName: 'HW1',
        courseInstanceId: instance.id,
        shortName: 'Z-other',
      });

      assert.equal(result.status, 302);
      assert.include(result.headers.get('location'), '/file_view');
      expect(load).not.toHaveBeenCalled();
      assert.equal(
        (await selectCourseById('1')).commit_hash,
        await getCourseCommitHash(courseRepo.courseOriginDir),
      );
      assert.sameDeepMembers(
        await chunks.selectChunksForCourse('1'),
        before.filter(({ assessment_id }) => assessment_id !== target.id),
      );
      assert.equal((await fetchClientFile(target.id, instance.id)).status, 404);
    });
  });

  test('keeps the existing client file active if the new assessment chunk fails to upload', async () => {
    await withSettingsSync(async () => {
      const target = await selectAssessmentByShortName({
        course_instance_id: '1',
        short_name: 'HW2',
      });
      const beforeCommit = (await selectCourseById('1')).commit_hash;
      const beforeChunks = await chunks.selectChunksForCourse('1');
      const original = await fetchClientFile(target.id);
      assert.equal(original.status, 200);
      const previousContents = Buffer.from(await original.arrayBuffer());
      const contents = Buffer.concat([previousContents, Buffer.from('\n% pending\n')]);
      const load = vi.spyOn(courseDB, 'loadFullCourse');

      const result = await withConfig({ chunksS3Bucket: 'missing-assessment-chunks-bucket' }, () =>
        editClientFile({ assessmentId: target.id, assessmentShortName: 'HW2', contents }),
      );

      assert.equal(result.status, 302);
      assert.include(result.headers.get('location'), '/edit_error/');
      expect(load).not.toHaveBeenCalled();
      const pushedCommit = await getCourseCommitHash(courseRepo.courseOriginDir);
      assert.notEqual(pushedCommit, beforeCommit);
      assert.equal((await selectCourseById('1')).commit_hash, beforeCommit);
      assert.sameDeepMembers(await chunks.selectChunksForCourse('1'), beforeChunks);
      const stillActive = await fetchClientFile(target.id);
      assert.equal(stillActive.status, 200);
      assert.deepEqual(Buffer.from(await stillActive.arrayBuffer()), previousContents);

      await pull();
      assert.equal((await selectCourseById('1')).commit_hash, pushedCommit);
      const recovered = await fetchClientFile(target.id);
      assert.equal(recovered.status, 200);
      assert.deepEqual(Buffer.from(await recovered.arrayBuffer()), contents);
    });
  });

  test('restores an assessment client file from Git when another assessment is saved', async () => {
    await withSettingsSync(async () => {
      const hw2 = await selectAssessmentByShortName({ course_instance_id: '1', short_name: 'HW2' });
      const readPublishedPdf = async () => {
        const response = await fetchClientFile(hw2.id);
        assert.equal(response.status, 200);
        return Buffer.from(await response.arrayBuffer());
      };
      const gitPdf = await readPublishedPdf();
      const localPdf = Buffer.concat([gitPdf, Buffer.from('\n% working tree only\n')]);
      await withConfig({ fileEditorUseGit: false }, () =>
        editClientFile({ assessmentId: hw2.id, assessmentShortName: 'HW2', contents: localPdf }),
      );
      assert.deepEqual(await readPublishedPdf(), localPdf);

      const hw1 = await getTarget();
      const title = 'Saved after a working-tree edit';
      await saveAssessmentFile(hw1.id, (info) => ({ ...info, title }));
      assert.equal((await selectAssessmentById(hw1.id)).title, title);
      assert.deepEqual(await readPublishedPdf(), gitPdf);
    });
  });

  test('keeps the Default module heading and order in sync across course instances', async () => {
    const otherDir = 'courseInstances/DefaultModules';
    const otherAssessment = `${otherDir}/assessments/HW1/infoAssessment.json`;
    await fs.outputJson(
      path.join(courseRepo.courseOriginDir, otherDir, 'infoCourseInstance.json'),
      {
        ...(await fs.readJson(
          path.join(courseTemplateDir, 'courseInstances/Fa18/infoCourseInstance.json'),
        )),
        uuid: randomUUID(),
      },
    );
    await fs.outputJson(path.join(courseRepo.courseOriginDir, otherAssessment), {
      ...(await fs.readJson(path.join(courseTemplateDir, infoFile))),
      uuid: randomUUID(),
    });
    await commitOriginAndSync(courseRepo, 'Add another course instance using the Default module', [
      otherDir,
    ]);

    await withSettingsSync(async () => {
      const target = await getTarget();
      const hw2 = await selectAssessmentByShortName({ course_instance_id: '1', short_name: 'HW2' });
      const otherInstance = await selectCourseInstanceByShortName({
        course: await selectCourseById('1'),
        shortName: 'DefaultModules',
      });
      const other = await selectAssessmentByShortName({
        course_instance_id: otherInstance.id,
        short_name: 'HW1',
      });
      const editOtherModule = (module?: string) =>
        saveAssessmentFile(
          other.id,
          (info) => ({ ...info, module }),
          otherAssessment,
          otherInstance.id,
        );
      await saveAssessmentFile(
        hw2.id,
        (info) => ({ ...info, module: 'Zeta' }),
        'courseInstances/Fa18/assessments/HW2/infoAssessment.json',
      );
      await saveAssessmentFile(target.id, (info) => ({ ...info, module: undefined }));

      const load = vi.spyOn(courseDB, 'loadFullCourse');
      const checkCatalogAfterSave = async (headings: string[]) => {
        expect(load).not.toHaveBeenCalled();
        const afterSave = await selectAssessmentModulesForCourse('1');
        assert.deepEqual(
          afterSave.map(({ heading }) => heading),
          headings,
        );
        assert.equal(
          (await selectAssessmentById(target.id)).assessment_module_id,
          other.assessment_module_id,
        );
        await pull();
        expect(load).toHaveBeenCalledOnce();
        assert.deepEqual(await selectAssessmentModulesForCourse('1'), afterSave);
        load.mockClear();
      };
      const explicitHeadings = ['Second module', 'Default', 'Zeta'];
      const fallbackHeadings = ['Second module', 'Zeta', 'Default module'];

      await saveAssessmentFile(target.id, (info) => ({ ...info, module: 'Default' }));
      await checkCatalogAfterSave(explicitHeadings);

      await editOtherModule('Default');
      await saveAssessmentFile(target.id, (info) => ({ ...info, module: undefined }));
      await checkCatalogAfterSave(explicitHeadings);

      await editOtherModule();
      await checkCatalogAfterSave(fallbackHeadings);

      const created = await addAssessment('ExplicitDefault', 'Default');
      assert.equal(created.assessment_module_id, other.assessment_module_id);
      await checkCatalogAfterSave(explicitHeadings);
    });
  });

  test('reconciles a missing assessment file when a folder gains or loses its last child', async () => {
    await withSettingsSync(async () => {
      const group = 'NestedUnit';
      const assessment = await addAssessment(group + '/Only', 'Module2');
      const readme = `courseInstances/Fa18/assessments/${group}/README.md`;
      await fs.outputFile(path.join(courseRepo.courseOriginDir, readme), 'Unit notes');
      await commitOriginAndSync(courseRepo, 'Add notes to an assessment folder', [readme]);
      await pull();

      const infoPath = path.join(assessmentLiveDir(), group, 'Only', 'infoAssessment.json');
      const info: AssessmentJsonInput = await fs.readJson(infoPath);
      const client = await createTrpcClient(assessment.id);
      const load = vi.spyOn(courseDB, 'loadFullCourse');
      await expect(
        client.assessmentSettings.updateAssessment.mutate({
          ...defaultMutationFields,
          short_name: 'MovedOutOfUnit',
          title: info.title,
          set: info.set,
          number: info.number,
          module: info.module ?? 'Default',
          shuffle_questions: assessment.shuffle_questions ?? assessment.type === 'Exam',
          origHash: await getOrigHash(infoPath),
        }),
      ).rejects.toThrow('Failed to update assessment');
      expect(load).toHaveBeenCalledOnce();
      const parent = () =>
        selectOptionalAssessmentByShortName({ course_instance_id: '1', short_name: group });
      assert.include(
        (await parent())?.sync_errors ?? '',
        `Missing JSON file: courseInstances/Fa18/assessments/${group}/infoAssessment.json`,
      );

      load.mockClear();
      await addAssessment(group + '/First');
      expect(load).toHaveBeenCalledOnce();
      assert.isNull(await parent());

      load.mockClear();
      await copyAssessment(assessment.id, group + '/Second');
      expect(load).not.toHaveBeenCalled();
    });
  });

  test('preserves a student access override through a title edit, a grading edit and question deletion', async () => {
    const qid = 'access-override';
    const file = `questions/${qid}/info.json`;
    const remoteAssessment = path.join(courseRepo.courseOriginDir, infoFile);
    const info = await fs.readJson(remoteAssessment);
    info.zones[0].questions.push({ id: qid, points: 6 });
    await fs.writeJson(remoteAssessment, info);
    await fs.outputJson(path.join(courseRepo.courseOriginDir, file), {
      ...(await fs.readJson(path.join(courseTemplateDir, 'questions/test/question/info.json'))),
      uuid: randomUUID(),
    });
    await commitOriginAndSync(courseRepo, 'Add a private question to the assessment', [
      file,
      infoFile,
    ]);

    await withSettingsSync(async () => {
      const target = await getTarget();
      const client = await createTrpcClient(target.id);
      const student = await getOrCreateUser({ uid: 'ana@example.com', name: 'Ana', uin: null });
      const enrollment = await createEnrollment({
        courseInstance: await selectCourseInstanceById('1'),
        userId: student.id,
        status: 'joined',
        firstJoinedAt: new Date(),
      });
      const uuid = randomUUID();
      const rule = { uuid, dateControl: { durationMinutes: 90 } };
      await client.accessControl.saveAllRules.mutate({
        origHash: await computeScopedJsonHash<AssessmentJsonInput>(
          path.join(courseRepo.courseLiveDir, infoFile),
          (json) => json.accessControl ?? [],
        ),
        rules: [{ dateControl: { release: { date: '2024-01-01T00:00:00' } } }],
        enrollmentRules: [{ enrollmentIds: [enrollment.id], ruleJson: rule }],
      });

      const checkOverride = async () => {
        const published: AssessmentJsonInput = await fs.readJson(remoteAssessment);
        expect(published.accessControl).toContainEqual(rule);
        const rules = await selectAccessControlRules(target, ['enrollment']);
        expect(rules).toEqual([
          expect.objectContaining({
            ...rule,
            enrollments: [
              expect.objectContaining({ enrollmentId: enrollment.id, uid: student.uid }),
            ],
          }),
        ]);
      };
      await checkOverride();

      const load = vi.spyOn(courseDB, 'loadFullCourse');
      const title = 'Title with a student override';
      await saveAssessmentFile(target.id, (json) => ({ ...json, title }));
      assert.equal((await selectAssessmentById(target.id)).title, title);
      await checkOverride();

      const question = await selectQuestionByQid({ course_id: '1', qid });
      const questionPath = `/pl/course_instance/1/instructor/question/${question.id}`;
      const original = await fs.readFile(path.join(courseRepo.courseLiveDir, file), 'utf8');
      await postFileEdit(`${questionPath}/file_edit/${encodePath(file)}`, original, {
        ...JSON.parse(original),
        gradingMethod: 'Manual',
      });
      assert.equal((await getLink(target.id, qid)).max_manual_points, 6);
      await checkOverride();

      const response = await postForm(`${questionPath}/settings`, { __action: 'delete_question' });
      assert.include(response.headers.get('location'), '/course_admin/questions');
      assert.isFalse(await fs.pathExists(path.join(courseRepo.courseOriginDir, file)));
      await checkOverride();
      expect(load).not.toHaveBeenCalled();
    });
  });
});
