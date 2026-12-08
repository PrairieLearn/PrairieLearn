import fs, { mkdtempDisposable } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { assert, describe, expect, it, vi } from 'vitest';

import { extractZipArchive } from '@prairielearn/utils/zip';
import {
  getWorkspaceExamGraceSnapshotPath,
  writeWorkspaceGradedFilesSnapshot,
} from '@prairielearn/workspace-utils';

import { captureExamGraceSnapshot } from './exam-grace-snapshots.js';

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
      capture: async () => {
        assert.isTrue(paused);
        await writeSnapshot(directory.path);
      },
      now: () => new Date(deadline.getTime() - 1),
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

  it.each(['before', 'during'] as const)(
    'rejects a capture when the deadline passes %s the Docker pause',
    async (when) => {
      let time = new Date(deadline.getTime() + (when === 'before' ? 1 : -1));
      const pause = vi.fn(async () => {
        time = new Date(deadline.getTime() + 1);
      });
      const unpause = vi.fn(async () => {});
      const capture = vi.fn(async () => {});
      await expect(
        captureExamGraceSnapshot({
          deadline,
          containers: [{ pause, unpause }],
          capture,
          now: () => time,
        }),
      ).rejects.toThrow('before the exam deadline');
      expect(pause).toHaveBeenCalledTimes(when === 'before' ? 0 : 1);
      expect(unpause).toHaveBeenCalledTimes(when === 'before' ? 0 : 1);
      expect(capture).not.toHaveBeenCalled();
    },
  );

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
        now: () => deadline,
      }),
    ).rejects.toThrow('Docker connection lost');
    assert.isFalse(paused);
    assert.isEmpty(await fs.readdir(directory.path));
  });
});
