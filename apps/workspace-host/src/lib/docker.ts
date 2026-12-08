import { setTimeout as sleep } from 'node:timers/promises';

/**
 * Converts Docker's custom multiplexed stream format into a normal string.
 * This essentially entails removing each 8-byte header.
 *
 * For more information about this format, see
 * https://docs.docker.com/engine/api/v1.41/#tag/Container/operation/ContainerAttach
 * https://github.com/apocas/dockerode/issues/456
 * https://github.com/moby/moby/issues/32794
 *
 */
export function parseDockerLogs(buffer: Buffer): Buffer {
  const outputChunks: Buffer[] = [];

  while (buffer.length > 0) {
    // Ensure that we gracefully handle the case where we have a partial header.
    // In that case, we'll just discard the rest of the buffer.
    const header = bufferSlice(8);
    if (header.length < 8) break;

    // The header contains both the stream type (stdin/stdout/stderr) and the
    // length of the data that follows. We won't differentiate between stdout
    // and stderr, so we'll just ignore that byte.
    const dataLength = header.readUInt32BE(4);

    const content = bufferSlice(dataLength);
    outputChunks.push(content);
  }

  function bufferSlice(end: number) {
    const out = buffer.subarray(0, end);
    buffer = buffer.subarray(end, buffer.length);
    return out;
  }

  return Buffer.concat(outputChunks);
}

/** An unpause may take effect even if Docker loses the response. */
export async function unpauseWorkspaceContainer(
  container: {
    unpause(options: { abortSignal: AbortSignal }): Promise<unknown>;
    inspect(options: { abortSignal: AbortSignal }): Promise<{ State: { Paused: boolean } }>;
  },
  onResumeFailure?: () => Promise<void>,
) {
  const requestOptions = () => ({ abortSignal: AbortSignal.timeout(5_000) });
  const isPaused = () =>
    container.inspect(requestOptions()).then(
      ({ State }) => State.Paused,
      (err) => {
        if (err.statusCode === 404) return false;
        throw err;
      },
    );
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      if (attempt > 0) {
        await sleep(100);
        if (!(await isPaused())) return;
      }
      await container.unpause(requestOptions());
      return;
    } catch (err) {
      lastError = err;
    }
  }
  try {
    if (!(await isPaused())) return;
  } catch (err) {
    lastError = err;
  }
  await onResumeFailure?.();
  throw lastError;
}
