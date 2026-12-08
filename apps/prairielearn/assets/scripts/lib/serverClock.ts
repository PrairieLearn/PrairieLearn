/** Relates server timestamps to the browser's monotonic clock without assuming synchronized clocks. */
export function createServerClock(serverNow: string) {
  let origin = performance.now() - Date.parse(serverNow);
  return {
    toClientTime(serverTime: string) {
      return origin + Date.parse(serverTime);
    },
    observeSample(serverTime: string, requestedAt: number) {
      // The server sampled its clock between request and response. Keep the previous
      // estimate within those bounds, so a delayed reply doesn't restart the countdown.
      const serverSample = Date.parse(serverTime);
      const sampledAt = Math.min(performance.now(), Math.max(requestedAt, origin + serverSample));
      origin = sampledAt - serverSample;
      return sampledAt;
    },
  };
}

export type ServerClock = ReturnType<typeof createServerClock>;
