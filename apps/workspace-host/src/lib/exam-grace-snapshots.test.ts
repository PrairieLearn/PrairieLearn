import fs, { mkdtempDisposable } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import type Docker from 'dockerode';
import { afterAll, assert, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import * as sqldb from '@prairielearn/postgres';
import { withResolvers } from '@prairielearn/utils';
import { extractZipArchive } from '@prairielearn/utils/zip';
import {
  getWorkspaceExamGraceSnapshotPath,
  writeWorkspaceGradedFilesSnapshot,
} from '@prairielearn/workspace-utils';

import { config } from './config.js';
import {
  captureExamGraceSnapshot,
  startExamGraceSnapshotScheduler,
} from './exam-grace-snapshots.js';

const sql = sqldb.loadSqlEquiv(import.meta.url);

describe('exam workspace snapshots', () => {
  const deadline = new Date('2026-12-03T15:00:00Z');
  const limits = { maxFiles: 10, maxSize: 1024 };

  async function writeSnapshot(root: string, snapshotLimits = limits) {
    await writeWorkspaceGradedFilesSnapshot(
      path.join(root, 'workspace-1-1', 'current'),
      ['*.py'],
      snapshotLimits,
      getWorkspaceExamGraceSnapshotPath(root, '1', 1, deadline),
    );
  }

  it('preserves the captured files after the container resumes and writes again', async () => {
    await using directory = await mkdtempDisposable(path.join(os.tmpdir(), 'exam-snapshot-'));
    const currentPath = path.join(directory.path, 'workspace-1-1', 'current');
    const answerPath = path.join(currentPath, 'answer.py');
    await fs.mkdir(currentPath, { recursive: true });
    await fs.writeFile(answerPath, 'Before the deadline');
    let paused = false;
    const capturedAt = await captureExamGraceSnapshot({
      deadline,
      containers: [
        {
          pause: async () => {
            paused = true;
          },
          unpause: async () => {
            paused = false;
            await fs.writeFile(answerPath, 'After the deadline');
          },
        },
      ],
      capture: () => writeSnapshot(directory.path),
      now: () => {
        assert.isTrue(paused);
        return new Date(deadline.getTime() - 1);
      },
    });

    assert.isFalse(paused);
    assert.isAtMost(capturedAt.getTime(), deadline.getTime());
    const extractedPath = path.join(directory.path, 'extracted');
    await extractZipArchive({
      archivePath: getWorkspaceExamGraceSnapshotPath(directory.path, '1', 1, deadline),
      destinationDir: extractedPath,
      maxEntries: limits.maxFiles,
      maxExtractedBytes: limits.maxSize,
    });
    assert.equal(
      await fs.readFile(path.join(extractedPath, 'answer.py'), 'utf8'),
      'Before the deadline',
    );
    assert.equal(await fs.readFile(answerPath, 'utf8'), 'After the deadline');
  });

  it('keeps the container paused through the deadline when the archive finishes early', async () => {
    vi.useFakeTimers({ now: deadline.getTime() - 250 });
    try {
      const unpause = vi.fn(async () => {});
      const captured = captureExamGraceSnapshot({
        deadline,
        containers: [{ pause: async () => {}, unpause }],
        capture: async () => {},
      });
      await vi.advanceTimersByTimeAsync(249);
      expect(unpause).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await captured;
      expect(unpause).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('resumes the container without publishing files when the pause finishes too late', async () => {
    await using directory = await mkdtempDisposable(path.join(os.tmpdir(), 'exam-snapshot-'));
    let paused = false;
    await expect(
      captureExamGraceSnapshot({
        deadline,
        containers: [
          {
            pause: async () => {
              paused = true;
            },
            unpause: async () => {
              paused = false;
            },
          },
        ],
        capture: () => writeSnapshot(directory.path),
        now: () => new Date(deadline.getTime() + 1),
      }),
    ).rejects.toThrow('before the exam deadline');
    assert.isFalse(paused);
    assert.isEmpty(await fs.readdir(directory.path));
  });

  it('resumes the container and leaves no partial archive after collection fails', async () => {
    await using directory = await mkdtempDisposable(path.join(os.tmpdir(), 'exam-snapshot-'));
    const workspacePath = path.join(directory.path, 'workspace-1-1');
    const currentPath = path.join(workspacePath, 'current');
    await fs.mkdir(currentPath, { recursive: true });
    await fs.writeFile(path.join(currentPath, 'answer.py'), 'Larger than the archive limit');
    let paused = false;
    await expect(
      captureExamGraceSnapshot({
        deadline,
        containers: [
          {
            pause: async () => {
              paused = true;
            },
            unpause: async () => {
              paused = false;
            },
          },
        ],
        capture: () => writeSnapshot(directory.path, { ...limits, maxSize: 1 }),
        now: () => new Date(deadline.getTime() - 1),
      }),
    ).rejects.toThrow('exceed limit');
    assert.isFalse(paused);
    assert.deepEqual(await fs.readdir(workspacePath), ['current']);
  });

  it('resumes the container when its pause succeeds but the Docker response is lost', async () => {
    await using directory = await mkdtempDisposable(path.join(os.tmpdir(), 'exam-snapshot-'));
    let paused = false;
    await expect(
      captureExamGraceSnapshot({
        deadline,
        containers: [
          {
            pause: async () => {
              paused = true;
              throw new Error('Docker connection lost');
            },
            unpause: async () => {
              paused = false;
            },
          },
        ],
        capture: () => writeSnapshot(directory.path),
      }),
    ).rejects.toThrow('Docker connection lost');
    assert.isFalse(paused);
    assert.isEmpty(await fs.readdir(directory.path));
  });
});

describe('exam workspace snapshot scheduler', () => {
  const postgres = sqldb.makePostgresTestUtils({
    database: 'prairielearn_workspace_snapshots',
    poolConfig: { max: 2 },
  });

  beforeAll(async () => {
    await postgres.createDatabase();
    await sqldb.execute(sql.create_tables);
  });
  afterAll(async () => postgres.dropDatabase());

  async function withBlockedCaptures(
    count: number,
    test: (context: {
      root: string;
      deadline: Date;
      states: { id: string; paused: boolean }[];
      client: sqldb.PoolClient;
      release: () => void;
    }) => Promise<void>,
  ) {
    await postgres.resetDatabase();
    await using directory = await mkdtempDisposable(path.join(os.tmpdir(), 'exam-scheduler-'));
    const previousRoot = config.workspaceHostHomeDirRoot;
    config.workspaceHostHomeDirRoot = directory.path;
    const deadline = new Date(Date.now() + 1_500);
    await sqldb.execute(sql.insert_workspaces, { count, deadline });
    const states = Array.from({ length: count }, (_, index) => ({
      id: String(index + 1),
      paused: false,
    }));
    for (const { id } of states) {
      const current = path.join(directory.path, `workspace-${id}-1`, 'current');
      await fs.mkdir(current, { recursive: true });
      await fs.writeFile(path.join(current, 'answer.py'), 'Work before the deadline');
    }
    const docker = {
      async listContainers(options: Docker.ContainerListOptions) {
        const filters = JSON.parse(String(options.filters)) as { label: string[] };
        return states
          .filter(({ id }) => filters.label.includes(`prairielearn.workspace-id=${id}`))
          .map(({ id }) => ({ Id: id, Names: [`/workspace-launch-${id}`] }));
      },
      getContainer(id: string) {
        const state = states.find((state) => state.id === id)!;
        return {
          async inspect() {
            return { State: { Running: true, Paused: state.paused } };
          },
          async pause() {
            state.paused = true;
          },
          async unpause() {
            state.paused = false;
          },
        };
      },
    };
    const queryCount = sqldb.defaultPool.queryCount;
    const stop = startExamGraceSnapshotScheduler({ instanceId: 'snapshot-test', docker });
    const clients: sqldb.PoolClient[] = [];
    const release = () => clients.splice(0).forEach((client) => client.release());
    try {
      await vi.waitFor(() => expect(sqldb.defaultPool.queryCount).toBeGreaterThan(queryCount));
      // Let the arming poll finish, then occupy both connections until after
      // the deadline. Freezing must not need either of those connections.
      clients.push(...(await Promise.all([sqldb.getClientAsync(), sqldb.getClientAsync()])));
      await sqldb.queryWithClientAsync(clients[0]!, sql.finish_launch, {});
      await sleep(Math.max(0, deadline.getTime() - Date.now() + 10));
      expect(states.every(({ paused }) => paused)).toBe(true);
      await test({ root: directory.path, deadline, states, client: clients[0]!, release });
    } finally {
      release();
      await stop();
      config.workspaceHostHomeDirRoot = previousRoot;
    }
  }

  it('captures armed workspaces through connection contention and completed launches', async () => {
    await withBlockedCaptures(3, async ({ root, deadline, release }) => {
      release();
      await vi.waitFor(async () => {
        const snapshots = await sqldb.queryRows(
          sql.select_snapshots,
          {},
          z.object({ captured_at: z.date().nullable(), capture_error: z.string().nullable() }),
        );
        expect(snapshots).toHaveLength(3);
        for (const snapshot of snapshots) {
          assert.isNotNull(snapshot.captured_at);
          assert.isAtMost(snapshot.captured_at.getTime(), deadline.getTime());
          assert.isNull(snapshot.capture_error);
        }
      });
      const extractedPath = path.join(root, 'extracted');
      await extractZipArchive({
        archivePath: getWorkspaceExamGraceSnapshotPath(root, '3', 1, deadline),
        destinationDir: extractedPath,
        maxEntries: 10,
        maxExtractedBytes: 1024,
      });
      expect(await fs.readFile(path.join(extractedPath, 'answer.py'), 'utf8')).toBe(
        'Work before the deadline',
      );
    });
  });

  it('leaves the snapshot pending when the workspace moves to another host during capture', async () => {
    await postgres.resetDatabase();
    await sqldb.execute(sql.insert_workspaces, { count: 1, deadline: new Date() });
    const inspecting = withResolvers<undefined>();
    const removed = withResolvers<undefined>();
    const stop = startExamGraceSnapshotScheduler({
      instanceId: 'snapshot-test',
      docker: {
        async listContainers() {
          inspecting.resolve(undefined);
          await removed.promise;
          return [];
        },
        getContainer() {
          throw new Error('The old host no longer has this container');
        },
      },
    });
    try {
      await inspecting.promise;
      await sqldb.execute(sql.reassign_workspace);
    } finally {
      removed.resolve(undefined);
      await stop();
    }
    expect(
      await sqldb.queryRow(
        sql.select_snapshots,
        z.object({
          captured_at: z.date().nullable(),
          capture_error: z.string().nullable(),
        }),
      ),
    ).toEqual({ captured_at: null, capture_error: null });
  });

  it.each(['relaunch', 'resume'] as const)(
    'rejects a workspace that changes through %s while its capture waits for a connection',
    async (change) => {
      await withBlockedCaptures(1, async ({ root, states, client, release }) => {
        if (change === 'relaunch') {
          await sqldb.queryWithClientAsync(client, sql.change_launch_uuid, {});
        } else {
          states[0].paused = false;
          await fs.writeFile(
            path.join(root, 'workspace-1-1', 'current', 'answer.py'),
            'Changes after the deadline',
          );
        }
        release();
        await vi.waitFor(async () => {
          const snapshot = await sqldb.queryRow(
            sql.select_snapshots,
            {},
            z.object({ captured_at: z.date().nullable(), capture_error: z.string().nullable() }),
          );
          assert.isNull(snapshot.captured_at);
          assert.isNotNull(snapshot.capture_error);
        });
        expect(await fs.readdir(path.join(root, 'workspace-1-1'))).toEqual(['current']);
      });
    },
  );
});
