import { mkdir, mkdtempDisposable, readFile, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import JSZip from 'jszip';
import { afterAll, assert, beforeAll, describe, expect, test, vi } from 'vitest';

import { execute, loadSqlEquiv, queryRow, queryScalar } from '@prairielearn/postgres';
import { IdSchema } from '@prairielearn/zod';

import { makeAssessmentInstance } from '../lib/assessment.js';
import { WorkspaceSchema } from '../lib/db-types.js';
import { ensureVariant } from '../lib/question-variant.js';
import { startUnassignedWorkspaceSnapshotScheduler } from '../lib/workspace-exam-grace.js';
import { WorkspaceSnapshotCaptureError, getGradedFiles } from '../lib/workspace.js';
import { selectAssessmentByTid } from '../models/assessment.js';
import { selectCourseInstanceById } from '../models/course-instances.js';
import { selectCourseById } from '../models/course.js';
import { selectQuestionByQid } from '../models/question.js';
import {
  insertWorkspaceExamGraceSnapshots,
  reconcileWorkspaceExamGraceSnapshots,
  selectOptionalWorkspaceExamGraceSnapshot,
} from '../models/workspace-exam-grace-snapshot.js';
import { incrementWorkspaceVersion } from '../models/workspace.js';

import * as helperServer from './helperServer.js';
import { getConfiguredUser } from './utils/auth.js';
import { withConfig } from './utils/config.js';

const sql = loadSqlEquiv(import.meta.url);

async function readCapturedAnswer(workspaceId: string, deadline: Date) {
  const archivePath = await getGradedFiles(workspaceId, { deadline });
  assert.isNotNull(archivePath);
  try {
    const archive = await JSZip.loadAsync(await readFile(archivePath));
    return await archive.files['starter_code.c'].async('string');
  } finally {
    await unlink(archivePath);
  }
}

// The scheduler and PostgreSQL use real time across three successive deadlines.
describe('Workspace exam deadline capture', { timeout: 20_000 }, () => {
  beforeAll(helperServer.before());
  afterAll(helperServer.after);

  test('captures unassigned workspaces automatically and retains each deadline archive after later edits and a reset', async () => {
    const courseInstance = await selectCourseInstanceById('1');
    const course = await selectCourseById(courseInstance.course_id);
    const user = await getConfiguredUser();
    const assessment = await selectAssessmentByTid({
      course_instance_id: courseInstance.id,
      tid: 'exam23-printing',
    });
    const assessmentInstanceId = await makeAssessmentInstance({
      assessment,
      user_id: user.id,
      authn_user_id: user.id,
      mode: 'Public',
      time_limit_min: 1,
      date: new Date(),
      client_fingerprint_id: null,
    });
    const instanceQuestionId = await queryScalar(
      sql.select_instance_question,
      { assessment_instance_id: assessmentInstanceId },
      IdSchema,
    );
    const question = await selectQuestionByQid({ course_id: course.id, qid: 'workspace' });
    const variant = await ensureVariant({
      question_id: question.id,
      instance_question_id: instanceQuestionId,
      user_id: user.id,
      authn_user_id: user.id,
      course_instance: courseInstance,
      variant_course: course,
      question_course: course,
      options: {},
      require_open: true,
      client_fingerprint_id: null,
    });
    const workspace = await queryRow(
      sql.stop_workspace,
      { workspace_id: variant.workspace_id },
      WorkspaceSchema,
    );
    await using directory = await mkdtempDisposable(join(tmpdir(), 'workspace-exam-grace-'));
    await withConfig({ workspaceHomeDirRoot: directory.path }, async () => {
      const workspaceDirectory = join(
        directory.path,
        `workspace-${workspace.id}-${workspace.version}`,
        'current',
      );
      await mkdir(workspaceDirectory, { recursive: true });
      const answerPath = join(workspaceDirectory, 'starter_code.c');
      await writeFile(answerPath, 'Work before the original deadline');
      const deadline = new Date(Date.now() + 2_000);
      await execute(sql.set_assessment_deadline, {
        assessment_instance_id: assessmentInstanceId,
        deadline,
      });
      const register = (deadline: Date) =>
        insertWorkspaceExamGraceSnapshots({
          assessment_instance_id: assessmentInstanceId,
          user_id: user.id,
          deadline,
        });
      await register(deadline);
      const stopScheduler = startUnassignedWorkspaceSnapshotScheduler();
      try {
        await vi.waitFor(
          async () =>
            expect(
              await selectOptionalWorkspaceExamGraceSnapshot({
                workspace_id: workspace.id,
                deadline,
              }),
            ).toMatchObject({ captured_at: expect.any(Date), capture_error: null }),
          { timeout: 5_000 },
        );
        await sleep(Math.max(0, deadline.getTime() - Date.now() + 10));
        await writeFile(answerPath, 'Changes after the original deadline');
        expect(await readCapturedAnswer(workspace.id, deadline)).toBe(
          'Work before the original deadline',
        );
        expect(await readCapturedAnswer(workspace.id, deadline)).toBe(
          'Work before the original deadline',
        );

        const extendedDeadline = new Date(Date.now() + 2_000);
        await execute(sql.set_assessment_deadline_with_microseconds, {
          assessment_instance_id: assessmentInstanceId,
          deadline: extendedDeadline,
        });
        await reconcileWorkspaceExamGraceSnapshots();
        const extendedSnapshot = await selectOptionalWorkspaceExamGraceSnapshot({
          workspace_id: workspace.id,
          deadline: extendedDeadline,
        });
        assert.isNotNull(extendedSnapshot);
        await register(extendedDeadline);
        await vi.waitFor(
          async () =>
            expect(
              await selectOptionalWorkspaceExamGraceSnapshot({
                workspace_id: workspace.id,
                deadline: extendedDeadline,
              }),
            ).toMatchObject({
              id: extendedSnapshot.id,
              captured_at: expect.any(Date),
              capture_error: null,
            }),
          { timeout: 5_000 },
        );
        await sleep(Math.max(0, extendedDeadline.getTime() - Date.now() + 10));
        await writeFile(answerPath, 'Changes after the extended deadline');
        const straddledDeadline = new Date(Date.now() + 2_000);
        const nextDeadline = new Date(Date.now() + 60_000);
        await register(straddledDeadline);
        await register(nextDeadline);
        // Record the early capture without racing the scheduler's 250 ms lead.
        await execute(sql.mark_snapshot_captured, {
          workspace_id: workspace.id,
          deadline: straddledDeadline,
        });
        await incrementWorkspaceVersion(workspace.id);
        await register(extendedDeadline);
        await reconcileWorkspaceExamGraceSnapshots();
        expect(await readCapturedAnswer(workspace.id, extendedDeadline)).toBe(
          'Changes after the original deadline',
        );
        expect(await readCapturedAnswer(workspace.id, deadline)).toBe(
          'Work before the original deadline',
        );

        expect(
          await selectOptionalWorkspaceExamGraceSnapshot({
            workspace_id: workspace.id,
            deadline: nextDeadline,
          }),
        ).toBeNull();
        await register(nextDeadline);
        expect(
          await selectOptionalWorkspaceExamGraceSnapshot({
            workspace_id: workspace.id,
            deadline: nextDeadline,
          }),
        ).toMatchObject({ workspace_version: workspace.version + 1 });

        await sleep(Math.max(0, straddledDeadline.getTime() - Date.now() + 10));
        await incrementWorkspaceVersion(workspace.id);
        await register(straddledDeadline);
        await expect(getGradedFiles(workspace.id, { deadline: straddledDeadline })).rejects.toThrow(
          WorkspaceSnapshotCaptureError,
        );
        expect(await readCapturedAnswer(workspace.id, deadline)).toBe(
          'Work before the original deadline',
        );
      } finally {
        await stopScheduler();
      }
    });
  });
});
