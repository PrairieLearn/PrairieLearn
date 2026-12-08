import { useQuery } from '@tanstack/react-query';
import clsx from 'clsx';
import { useEffect, useState } from 'react';

import { formatInterval } from '@prairielearn/formatter';

import { useTRPC } from '../../../trpc/course/context.js';

const windowLabel = { session: '5-hour limit', week: 'Weekly limit' };

export function formatResetInterval(milliseconds: number) {
  return formatInterval(Math.ceil(milliseconds / 60_000) * 60_000, { fullPartNames: true });
}

/**
 * The user's usage limits from PrairieLearn, and the current time for their countdowns.
 * `reachedUntil` is when every reached limit has reset, or null if none is reached; it is
 * undefined until the limits load.
 */
export function useUsageLimits({
  refetchInterval = false,
}: { refetchInterval?: number | false } = {}) {
  const trpc = useTRPC();
  const [now, setNow] = useState(Date.now);
  // Keep the countdowns current, and notice a reset soon after it passes.
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 10_000);
    return () => window.clearInterval(timer);
  }, []);
  const query = useQuery({
    ...trpc.courseAgent.limits.queryOptions(),
    refetchInterval,
  });
  // Limits cached from before the user was blocked may predate the limit, so only a successful
  // fetch since this mounted decides whether one is reached; a failed one keeps the cached data.
  const reached = (query.isFetchedAfterMount && query.isSuccess ? query.data : undefined)?.flatMap(
    ({ used, resetsAt }) => (used >= 1 && resetsAt.getTime() > now ? [resetsAt.getTime()] : []),
  );
  const reachedUntil = reached && (reached.length > 0 ? Math.max(...reached) : null);
  return { query, now, reachedUntil };
}

/** The user's share of each course agent usage limit and when it resets. */
export function UsageLimits({
  usage: { query, now },
  className,
}: {
  usage: ReturnType<typeof useUsageLimits>;
  className?: string;
}) {
  if (!query.data) {
    return (
      <div className={clsx('small', className)}>{query.isError ? 'Unavailable' : 'Loading'}</div>
    );
  }
  return (
    <ul className={clsx('list-unstyled small', className)}>
      {query.data.map(({ window, used, resetsAt }) => {
        const remaining = resetsAt.getTime() - now;
        // A window that has ended resets in full, as PrairieLearn will see it on the next request.
        const percent = remaining > 0 ? Math.min(100, Math.floor(used * 100)) : 0;
        const percentText = percent > 0 ? `${percent}%` : remaining > 0 && used > 0 ? '<1%' : '0%';
        return (
          <li key={window}>
            {windowLabel[window]}: {percentText} used
            {remaining > 0 && used > 0 && `, resets in ${formatResetInterval(remaining)}`}
          </li>
        );
      })}
    </ul>
  );
}
