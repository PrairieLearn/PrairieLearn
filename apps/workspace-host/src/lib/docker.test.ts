import { assert, describe, expect, it, vi } from 'vitest';

import { parseDockerLogs, unpauseWorkspaceContainer } from './docker.js';

// See "Stream format" docs on the Docker ContainerAttach API:
// https://docs.docker.com/engine/api/v1.41/#tag/Container/operation/ContainerAttach
describe('parseDockerLogs', () => {
  it('handles empty case', () => {
    assert.deepEqual(parseDockerLogs(Buffer.from([])), Buffer.from([]));
  });

  it('handles one line of stdout', () => {
    // 8-byte header + 13-byte string
    const input = Buffer.alloc(21, 0);
    input.writeUInt32BE(1, 0);
    input.writeUInt32BE(13, 4);
    input.write('hello world!\n', 8);
    assert.deepEqual(parseDockerLogs(input).toString(), 'hello world!\n');
  });

  it('handles missing bytes at the end', () => {
    // 8-byte header + 5 byte string
    const input = Buffer.alloc(13, 0);
    input.writeUInt32BE(1, 0);
    // Lie and claim that there are 13 bytes here
    input.writeUInt32BE(13, 4);
    input.write('hello', 8);
    assert.deepEqual(parseDockerLogs(input).toString(), 'hello');
  });

  it('handles truncated header', () => {
    // 8-byte header + 5 byte string + partial 4-byte header
    const input = Buffer.alloc(17, 0);
    input.writeUInt32BE(1, 0);
    input.writeUInt32BE(5, 4);
    input.write('hello', 8);
    input.writeUInt32BE(1, 13);
    assert.deepEqual(parseDockerLogs(input).toString(), 'hello');
  });
});

describe('unpauseWorkspaceContainer', () => {
  it.each([true, false])(
    'checks whether Docker applied an unpause after a lost response (paused=%s)',
    async (paused) => {
      const container = {
        unpause: vi
          .fn<() => Promise<void>>()
          .mockRejectedValueOnce(new Error('Lost response'))
          .mockResolvedValue(undefined),
        inspect: async () => ({ State: { Paused: paused } }),
      };
      const recover = vi.fn(async () => {});
      await unpauseWorkspaceContainer(container, recover);
      expect(container.unpause).toHaveBeenCalledTimes(paused ? 2 : 1);
      expect(recover).not.toHaveBeenCalled();
    },
  );

  it.each(['paused', 'unknown'] as const)(
    'recovers when the final Docker inspection reports %s after unpause retries fail',
    async (state) => {
      const paused = { State: { Paused: true } };
      const inspect = vi.fn(async () => paused);
      if (state === 'unknown') {
        inspect
          .mockResolvedValueOnce(paused)
          .mockResolvedValueOnce(paused)
          .mockRejectedValueOnce(new Error('Docker inspection failed'));
      }
      const container = {
        unpause: vi.fn(async () => {
          throw new Error('Docker unavailable');
        }),
        inspect,
      };
      const recover = vi.fn(async () => {});
      await expect(unpauseWorkspaceContainer(container, recover)).rejects.toThrow(
        state === 'unknown' ? 'Docker inspection failed' : 'Docker unavailable',
      );
      expect(container.unpause).toHaveBeenCalledTimes(3);
      expect(recover).toHaveBeenCalledOnce();
    },
  );
});
