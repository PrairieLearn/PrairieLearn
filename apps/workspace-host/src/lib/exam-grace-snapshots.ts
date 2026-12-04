import path from 'node:path';

import type Docker from 'dockerode';
import { z } from 'zod';

import { logger } from '@prairielearn/logger';
import * as sqldb from '@prairielearn/postgres';
import * as Sentry from '@prairielearn/sentry';
import {
  getWorkspaceExamGraceSnapshotPath,
  writeWorkspaceGradedFilesSnapshot,
} from '@prairielearn/workspace-utils';

import { config } from './config.js';

const sql = sqldb.loadSqlEquiv(import.meta.url);

// Docker pause takes time. Freezing slightly early lets us reject delayed captures
// without admitting changes made after the deadline.
const FREEZE_LEAD_MS = 250;
const POLL_INTERVAL_MS = 1_000;

const SnapshotSchema = z.object({
  id: z.coerce.string(),
  workspace_id: z.coerce.string(),
  workspace_version: z.coerce.number(),
  deadline: z.coerce.date(),
});

const CaptureSchema = SnapshotSchema.extend({
  current_version: z.coerce.number(),
  launch_uuid: z.string().nullable(),
  state: z.enum(['uninitialized', 'stopped', 'launching', 'running']),
  workspace_graded_files: z.array(z.string()),
});

interface PausableContainer {
  pause(): Promise<unknown>;
  unpause(): Promise<unknown>;
}

/** Captures only bytes frozen before the deadline, even when the timer runs late. */
export async function captureExamGraceSnapshot({
  root,
  workspaceId,
  workspaceVersion,
  deadline,
  gradedFiles,
  containers,
  limits,
  now = () => new Date(),
}: {
  root: string;
  workspaceId: string;
  workspaceVersion: number;
  deadline: Date;
  gradedFiles: string[];
  containers: PausableContainer[];
  limits: { maxFiles: number; maxSize: number };
  now?: () => Date;
}): Promise<Date> {
  const paused: PausableContainer[] = [];
  try {
    for (const container of containers) {
      // A lost Docker response can report failure after the pause took effect.
      paused.push(container);
      await container.pause();
    }
    const capturedAt = now();
    if (capturedAt > deadline) {
      throw new Error('Workspace files could not be captured before the exam deadline.');
    }
    const snapshotPath = getWorkspaceExamGraceSnapshotPath(
      root,
      workspaceId,
      workspaceVersion,
      deadline,
    );
    await writeWorkspaceGradedFilesSnapshot(
      path.join(root, `workspace-${workspaceId}-${workspaceVersion}`, 'current'),
      gradedFiles,
      limits,
      snapshotPath,
    );
    return capturedAt;
  } finally {
    const results = await Promise.allSettled(paused.map((container) => container.unpause()));
    for (const result of results) {
      if (result.status === 'rejected') {
        logger.error('Error resuming workspace after exam snapshot', result.reason);
        Sentry.captureException(result.reason);
      }
    }
  }
}

export function startExamGraceSnapshotScheduler({
  instanceId,
  docker,
}: {
  instanceId: string;
  docker: Docker;
}) {
  const timers = new Map<string, NodeJS.Timeout>();

  async function capture(snapshot: z.infer<typeof SnapshotSchema>) {
    try {
      await sqldb.runInTransactionAsync(async () => {
        // Startup locks the workspace first; keep that order when coordinating a capture.
        await sqldb.execute(sql.lock_workspace, { workspace_id: snapshot.workspace_id });
        const current = await sqldb.queryOptionalRow(
          sql.select_and_lock_snapshot,
          { snapshot_id: snapshot.id, instance_id: instanceId },
          CaptureSchema,
        );
        if (!current) return;
        if (current.workspace_version !== current.current_version) {
          throw new Error('The workspace was reset before its exam files could be captured.');
        }
        if (current.state === 'launching') {
          throw new Error('The workspace was still launching at the exam deadline.');
        }

        // A stopped or rebooted workspace can still have a container until pruning runs.
        const containers = await docker.listContainers({
          all: true,
          filters: JSON.stringify({
            label: [
              `prairielearn.workspace-id=${current.workspace_id}`,
              `prairielearn.workspace-version=${current.workspace_version}`,
            ],
          }),
        });
        const running: Docker.Container[] = [];
        let currentContainerRunning = false;
        for (const info of containers) {
          const container = docker.getContainer(info.Id);
          const inspected = await container.inspect();
          if (inspected.State.Running && info.Names.includes(`/workspace-${current.launch_uuid}`)) {
            currentContainerRunning = true;
          }
          if (inspected.State.Running && !inspected.State.Paused) running.push(container);
        }
        if (current.state === 'running' && !currentContainerRunning) {
          throw new Error(
            'The running workspace container could not be found at the exam deadline.',
          );
        }
        const capturedAt = await captureExamGraceSnapshot({
          root: config.workspaceHostHomeDirRoot,
          workspaceId: current.workspace_id,
          workspaceVersion: current.workspace_version,
          deadline: current.deadline,
          gradedFiles: current.workspace_graded_files,
          containers: running,
          limits: {
            maxFiles: config.workspaceMaxGradedFilesCount,
            maxSize: config.workspaceMaxGradedFilesSize,
          },
        });
        await sqldb.execute(sql.complete_snapshot, {
          snapshot_id: snapshot.id,
          captured_at: capturedAt,
        });
      });
    } catch (error) {
      logger.error(`Error capturing workspace ${snapshot.workspace_id} at exam deadline`, error);
      Sentry.captureException(error);
      await sqldb.execute(sql.fail_snapshot, {
        snapshot_id: snapshot.id,
        capture_error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      timers.delete(snapshot.id);
    }
  }

  async function poll() {
    try {
      const snapshots = await sqldb.queryRows(
        sql.select_pending_snapshots,
        { instance_id: instanceId },
        SnapshotSchema,
      );
      for (const snapshot of snapshots) {
        if (timers.has(snapshot.id)) continue;
        timers.set(
          snapshot.id,
          setTimeout(
            () => {
              void capture(snapshot).catch((error) => {
                logger.error('Error recording failed exam workspace snapshot', error);
                Sentry.captureException(error);
              });
            },
            Math.max(0, snapshot.deadline.getTime() - FREEZE_LEAD_MS - Date.now()),
          ).unref(),
        );
      }
    } catch (error) {
      logger.error('Error scheduling exam workspace snapshots', error);
      Sentry.captureException(error);
    } finally {
      setTimeout(() => void poll(), POLL_INTERVAL_MS).unref();
    }
  }
  void poll();
}
