/** Relates server timestamps to the browser's monotonic clock without assuming synchronized clocks. */
export function createServerClock(serverNow: string) {
  const serverStart = Date.parse(serverNow);
  const navigation = (
    performance.getEntriesByType('navigation') as PerformanceNavigationTiming[]
  ).at(0);
  // The server sampled the page clock after the browser started its request, before scripts ran.
  let editingOrigin = (navigation?.requestStart ?? 0) - serverStart;
  let origin = performance.now() - serverStart;
  return {
    toClientTime(serverTime: string) {
      return origin + Date.parse(serverTime);
    },
    remainingEditingMS(deadline: string) {
      return editingOrigin + Date.parse(deadline) - performance.now();
    },
    observeSample(serverTime: string, requestedAt: number) {
      const serverSample = Date.parse(serverTime);
      const receivedAt = performance.now();
      const bound = (estimate: number) => Math.min(receivedAt, Math.max(requestedAt, estimate));
      // Editing uses the earliest possible sample. Saving can use the previous estimate
      // within the request bounds so a slow outbound request doesn't consume the save window.
      const earliest = bound(editingOrigin + serverSample);
      editingOrigin = earliest - serverSample;
      origin = bound(origin + serverSample) - serverSample;
      return earliest;
    },
  };
}

export type ServerClock = ReturnType<typeof createServerClock>;
