import path from 'node:path';

import { z } from 'zod';

import { logger } from '@prairielearn/logger';
import {
  execute,
  loadSqlEquiv,
  queryOptionalRow,
  queryRows,
  runInTransactionAsync,
} from '@prairielearn/postgres';
import * as Sentry from '@prairielearn/sentry';
import {
  getWorkspaceExamGraceSnapshotPath,
  writeWorkspaceGradedFilesSnapshot,
} from '@prairielearn/workspace-utils';

import { reconcileWorkspaceExamGraceSnapshots } from '../models/workspace-exam-grace-snapshot.js';

import { config } from './config.js';
import { WorkspaceExamGraceSnapshotSchema, WorkspaceSchema } from './db-types.js';

const sql = loadSqlEquiv(import.meta.url);
const PendingSnapshotSchema = WorkspaceExamGraceSnapshotSchema.pick({
  id: true,
  workspace_id: true,
  workspace_version: true,
  deadline: true,
});
const CaptureSchema = z.object({
  snapshot: WorkspaceExamGraceSnapshotSchema,
  workspace: WorkspaceSchema,
  graded_files: z.array(z.string()),
});

/** Hosts capture running containers; the app handles workspaces that have no host. */
export function startUnassignedWorkspaceSnapshotScheduler() {
  let stopped = false;
  let pollTimer: NodeJS.Timeout | undefined;
  const timers = new Map<string, NodeJS.Timeout>();
  const pending = new Set<Promise<void>>();

  async function capture(snapshot: z.infer<typeof PendingSnapshotSchema>) {
    try {
      await runInTransactionAsync(async () => {
        // Startup locks the workspace first, so it cannot launch midway through this capture.
        await execute(sql.lock_workspace, { workspace_id: snapshot.workspace_id });
        const current = await queryOptionalRow(
          sql.select_and_lock_snapshot,
          { id: snapshot.id },
          CaptureSchema,
        );
        if (!current) return;
        const capturedAt = new Date();
        if (capturedAt > current.snapshot.deadline) {
          throw new Error('The workspace capture missed the exam deadline.');
        }
        if (
          current.workspace.version !== current.snapshot.workspace_version ||
          !['uninitialized', 'stopped'].includes(current.workspace.state)
        ) {
          throw new Error('The workspace was changing when its exam files were captured.');
        }
        const snapshotPath = getWorkspaceExamGraceSnapshotPath(
          config.workspaceHomeDirRoot,
          snapshot.workspace_id,
          snapshot.workspace_version,
          snapshot.deadline,
        );
        await writeWorkspaceGradedFilesSnapshot(
          path.join(
            config.workspaceHomeDirRoot,
            `workspace-${snapshot.workspace_id}-${snapshot.workspace_version}`,
            'current',
          ),
          current.graded_files,
          {
            maxFiles: config.workspaceMaxGradedFilesCount,
            maxSize: config.workspaceMaxGradedFilesSize,
          },
          snapshotPath,
        );
        await execute(sql.complete_snapshot, { id: snapshot.id, captured_at: capturedAt });
      });
    } catch (error) {
      logger.error(`Error capturing unassigned workspace ${snapshot.workspace_id}`, error);
      Sentry.captureException(error);
      await execute(sql.fail_snapshot, { id: snapshot.id });
    } finally {
      timers.delete(snapshot.id);
    }
  }

  async function poll() {
    try {
      await reconcileWorkspaceExamGraceSnapshots();
      const snapshots = await queryRows(sql.select_pending_snapshots, {}, PendingSnapshotSchema);
      for (const snapshot of snapshots) {
        if (stopped || timers.has(snapshot.id)) continue;
        const timer = setTimeout(
          () => {
            const promise = capture(snapshot)
              .catch((error) => {
                logger.error('Error recording failed workspace snapshot', error);
                Sentry.captureException(error);
              })
              .finally(() => pending.delete(promise));
            pending.add(promise);
          },
          Math.max(0, snapshot.deadline.getTime() - 250 - Date.now()),
        );
        timer.unref();
        timers.set(snapshot.id, timer);
      }
    } catch (error) {
      logger.error('Error scheduling unassigned workspace snapshots', error);
      Sentry.captureException(error);
    } finally {
      if (!stopped) pollTimer = setTimeout(queuePoll, 1_000).unref();
    }
  }

  function queuePoll() {
    const promise = poll().finally(() => pending.delete(promise));
    pending.add(promise);
  }
  queuePoll();

  return async () => {
    stopped = true;
    clearTimeout(pollTimer);
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
    await Promise.allSettled(pending);
  };
}
