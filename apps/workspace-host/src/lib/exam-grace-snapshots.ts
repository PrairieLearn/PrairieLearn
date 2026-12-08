import path from 'node:path';

import type Docker from 'dockerode';
import { z } from 'zod';

import { logger } from '@prairielearn/logger';
import * as sqldb from '@prairielearn/postgres';
import * as Sentry from '@prairielearn/sentry';
import {
  getWorkspaceExamGraceSnapshotPath,
  updateWorkspaceState,
  writeWorkspaceGradedFilesSnapshot,
} from '@prairielearn/workspace-utils';

import { config } from './config.js';
import { unpauseWorkspaceContainer } from './docker.js';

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
  current_version: z.coerce.number(),
  launch_uuid: z.string().nullable(),
  state: z.enum(['uninitialized', 'stopped', 'launching', 'running']),
});

const CaptureSchema = SnapshotSchema.extend({
  workspace_graded_files: z.array(z.string()),
});

interface PausableContainer {
  pause(): Promise<unknown>;
  unpause(): Promise<unknown>;
}

/** Captures only bytes frozen before the deadline, even when the timer runs late. */
export async function captureExamGraceSnapshot({
  deadline,
  containers,
  capture,
  now = () => new Date(),
}: {
  deadline: Date;
  containers: PausableContainer[];
  capture: (capturedAt: Date) => Promise<void>;
  now?: () => Date;
}): Promise<Date> {
  const checkDeadline = () => {
    const time = now();
    if (time > deadline) {
      throw new Error('Workspace files could not be captured before the exam deadline.');
    }
    return time;
  };
  const paused: PausableContainer[] = [];
  try {
    for (const container of containers) {
      checkDeadline();
      // A lost Docker response can report failure after the pause took effect.
      paused.push(container);
      await container.pause();
    }
    const capturedAt = checkDeadline();
    await capture(capturedAt);
    // An early archive is only final if no writer can resume before its deadline.
    const remaining = deadline.getTime() - now().getTime();
    if (paused.length > 0 && remaining > 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, remaining));
    }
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

interface WorkspaceLaunch {
  id: string;
  version: number;
  launch_uuid: string | null;
}

async function stopPausedWorkspace(workspace: WorkspaceLaunch, instanceId: string) {
  // The host prunes stopped workspaces. Never stop a replacement launch or another host's workspace.
  await sqldb.runInTransactionAsync(async () => {
    const current = await sqldb.queryOptionalScalar(
      sql.lock_current_launch,
      {
        workspace_id: workspace.id,
        version: workspace.version,
        launch_uuid: workspace.launch_uuid,
        instance_id: instanceId,
      },
      z.coerce.string(),
    );
    if (current) {
      await updateWorkspaceState(
        current,
        'stopped',
        'The workspace could not resume. Please relaunch it.',
      );
    }
  });
}

export async function resumeWorkspaceAfterHostRestart(
  container: Parameters<typeof unpauseWorkspaceContainer>[0],
  workspace: WorkspaceLaunch,
  instanceId: string,
) {
  try {
    await unpauseWorkspaceContainer(container);
  } catch (err) {
    logger.error(`Error resuming workspace ${workspace.id} after host restart`, err);
    Sentry.captureException(err);
    await stopPausedWorkspace(workspace, instanceId);
  }
}

export async function startExamGraceSnapshotScheduler({
  instanceId,
  docker,
  postgresConfig,
}: {
  instanceId: string;
  postgresConfig: sqldb.PostgresPoolConfig;
  docker: {
    listContainers(
      options: Docker.ContainerListOptions,
    ): Promise<{ Id: string; Names: string[] }[]>;
    getContainer(id: string): PausableContainer & {
      inspect(): Promise<{ State: { Running: boolean; Paused: boolean } }>;
    };
  };
}) {
  // A slow archive can occupy the main pool beyond a different workspace's deadline.
  // Use one separate connection for all final deadline checks. They don't wait for row locks or Docker.
  const deadlineChecks = new sqldb.PostgresPool();
  try {
    await deadlineChecks.initAsync({ ...postgresConfig, max: 1 }, (err) => {
      logger.error('Exam workspace deadline check connection failed', err);
    });
  } catch (error) {
    await deadlineChecks.closeAsync();
    throw error;
  }
  let stopped = false;
  let pollTimer: NodeJS.Timeout | undefined;
  let polling: Promise<void> | undefined;
  const timers = new Map<
    string,
    { timer: NodeJS.Timeout; started: boolean; snapshot: z.infer<typeof SnapshotSchema> }
  >();
  const captures = new Map<string, Promise<void>>();

  async function inspectContainers(snapshot: z.infer<typeof SnapshotSchema>) {
    const containers = await docker.listContainers({
      all: true,
      filters: JSON.stringify({
        label: [
          `prairielearn.workspace-id=${snapshot.workspace_id}`,
          `prairielearn.workspace-version=${snapshot.workspace_version}`,
        ],
      }),
    });
    return await Promise.all(
      containers.map(async (info) => {
        const container = docker.getContainer(info.Id);
        const inspected = await container.inspect();
        return { info, container, state: inspected.State };
      }),
    );
  }

  async function capture(snapshot: z.infer<typeof SnapshotSchema>) {
    try {
      if (snapshot.workspace_version !== snapshot.current_version) {
        throw new Error('The workspace was reset before its exam files could be captured.');
      }
      if (snapshot.state === 'uninitialized') {
        throw new Error('The workspace was still launching at the exam deadline.');
      }

      const containers = await inspectContainers(snapshot);
      if (
        (snapshot.state === 'running' || snapshot.state === 'launching') &&
        !containers.some(
          ({ info, state }) =>
            state.Running && info.Names.includes(`/workspace-${snapshot.launch_uuid}`),
        )
      ) {
        throw new Error('The running workspace container could not be found at the exam deadline.');
      }
      const frozenContainers = new Set(
        containers.filter(({ state }) => state.Running).map(({ info }) => info.Id),
      );
      const expectedState = snapshot.state === 'launching' ? 'running' : snapshot.state;
      // Decide immediately before freezing, even if the timer was armed before the deadline changed.
      const current = await deadlineChecks.queryOptionalRow(
        sql.select_pending_snapshots,
        { instance_id: instanceId, snapshot_id: snapshot.id },
        SnapshotSchema,
      );
      if (!current) return;

      await captureExamGraceSnapshot({
        deadline: snapshot.deadline,
        containers: containers
          .filter(({ state }) => state.Running && !state.Paused)
          .map(({ info, container }) => ({
            pause: () => container.pause(),
            unpause: () =>
              unpauseWorkspaceContainer(
                container,
                info.Names.includes(`/workspace-${snapshot.launch_uuid}`)
                  ? () =>
                      stopPausedWorkspace(
                        {
                          id: snapshot.workspace_id,
                          version: snapshot.workspace_version,
                          launch_uuid: snapshot.launch_uuid,
                        },
                        instanceId,
                      )
                  : undefined,
              ),
          })),
        capture: async (capturedAt) => {
          await sqldb.runInTransactionAsync(async () => {
            // Startup locks the workspace first; keep that order when coordinating a capture.
            await sqldb.execute(sql.lock_workspace, { workspace_id: snapshot.workspace_id });
            const current = await sqldb.queryOptionalRow(
              sql.select_and_lock_snapshot,
              { snapshot_id: snapshot.id, instance_id: instanceId },
              CaptureSchema,
            );
            if (!current) return;
            if (
              current.current_version !== snapshot.current_version ||
              current.launch_uuid !== snapshot.launch_uuid ||
              current.state !== expectedState
            ) {
              throw new Error('The workspace changed before its exam files could be captured.');
            }
            const writers = await inspectContainers(current);
            if (
              writers.some(
                ({ info, state }) =>
                  state.Running && (!state.Paused || !frozenContainers.has(info.Id)),
              )
            ) {
              throw new Error('The workspace resumed before its exam files could be captured.');
            }
            await writeWorkspaceGradedFilesSnapshot(
              path.join(
                config.workspaceHostHomeDirRoot,
                `workspace-${current.workspace_id}-${current.workspace_version}`,
                'current',
              ),
              current.workspace_graded_files,
              {
                maxFiles: config.workspaceMaxGradedFilesCount,
                maxSize: config.workspaceMaxGradedFilesSize,
              },
              getWorkspaceExamGraceSnapshotPath(
                config.workspaceHostHomeDirRoot,
                current.workspace_id,
                current.workspace_version,
                current.deadline,
              ),
            );
            await sqldb.execute(sql.complete_snapshot, {
              snapshot_id: snapshot.id,
              captured_at: capturedAt,
            });
          });
        },
      });
    } catch (error) {
      // The workspace may have been reassigned while Docker was freezing it.
      const failed = await sqldb.execute(sql.fail_snapshot, {
        snapshot_id: snapshot.id,
        workspace_id: snapshot.workspace_id,
        instance_id: instanceId,
        capture_error: error instanceof Error ? error.message : String(error),
      });
      if (failed) {
        logger.error(`Error capturing workspace ${snapshot.workspace_id} at exam deadline`, error);
        Sentry.captureException(error);
      }
    }
  }

  async function poll() {
    try {
      const snapshots = await sqldb.queryRows(
        sql.select_pending_snapshots,
        { instance_id: instanceId, snapshot_id: null },
        SnapshotSchema,
      );
      const pendingIds = new Set(snapshots.map((snapshot) => snapshot.id));
      for (const [id, entry] of timers) {
        if (!entry.started && !pendingIds.has(id)) {
          clearTimeout(entry.timer);
          timers.delete(id);
        }
      }
      for (const snapshot of snapshots) {
        if (stopped) break;
        const scheduled = timers.get(snapshot.id);
        if (scheduled) {
          scheduled.snapshot = snapshot;
          continue;
        }
        const entry = {
          snapshot,
          started: false,
          timer: setTimeout(
            () => {
              entry.started = true;
              // Different deadlines for one workspace must not resume each
              // other's containers while either archive is still being written.
              const previous = captures.get(snapshot.workspace_id) ?? Promise.resolve();
              const promise = previous
                .then(() => capture(entry.snapshot))
                .catch((error) => {
                  logger.error('Error recording failed exam workspace snapshot', error);
                  Sentry.captureException(error);
                })
                .finally(() => {
                  timers.delete(snapshot.id);
                  if (captures.get(snapshot.workspace_id) === promise) {
                    captures.delete(snapshot.workspace_id);
                  }
                });
              captures.set(snapshot.workspace_id, promise);
            },
            Math.max(0, snapshot.deadline.getTime() - FREEZE_LEAD_MS - Date.now()),
          ).unref(),
        };
        timers.set(snapshot.id, entry);
      }
    } catch (error) {
      logger.error('Error scheduling exam workspace snapshots', error);
      Sentry.captureException(error);
    } finally {
      if (!stopped) pollTimer = setTimeout(queuePoll, POLL_INTERVAL_MS).unref();
    }
  }
  function queuePoll() {
    polling = poll();
  }
  await poll();

  return async () => {
    stopped = true;
    clearTimeout(pollTimer);
    for (const { timer } of timers.values()) clearTimeout(timer);
    await Promise.allSettled([polling, ...captures.values()]);
    await deadlineChecks.closeAsync();
  };
}
