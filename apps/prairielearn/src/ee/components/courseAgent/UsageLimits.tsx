import { useQuery } from '@tanstack/react-query';
import clsx from 'clsx';
import { useEffect, useState } from 'react';
import { Alert } from 'react-bootstrap';

import { formatInterval } from '@prairielearn/formatter';

import { useTRPC } from '../../../trpc/course/context.js';

const windowLabel = { session: '5-hour limit', week: 'Weekly limit' };

function formatResetInterval(milliseconds: number) {
  return formatInterval(Math.ceil(milliseconds / 60_000) * 60_000, { fullPartNames: true });
}

/**
 * The user's usage limits from PrairieLearn, and the current time for their countdowns.
 * `reachedUntil` is when every reached limit has reset, or null when no limit applies.
 */
export function useUsageLimits({
  enabled = true,
  refetchInterval = false,
}: {
  enabled?: boolean;
  refetchInterval?: number | false;
} = {}) {
  const trpc = useTRPC();
  const [now, setNow] = useState(Date.now);
  // Keep the countdowns current, and notice a reset soon after it passes.
  useEffect(() => {
    if (!enabled) return;
    const timer = window.setInterval(() => setNow(Date.now()), 10_000);
    return () => window.clearInterval(timer);
  }, [enabled]);
  const query = useQuery({
    ...trpc.courseAgent.limits.queryOptions(),
    enabled,
    refetchInterval,
  });
  const reached = query.data?.flatMap(({ used, resetsAt }) =>
    used >= 1 && resetsAt.getTime() > now ? [resetsAt.getTime()] : [],
  );
  const reachedUntil = reached && reached.length > 0 ? Math.max(...reached) : null;
  return { query, now, reachedUntil };
}

/** Shown across conversations while a usage limit applies; disappears once it resets. */
export function UsageLimitAlert({
  usage,
  reachedUntil = usage.reachedUntil,
  className,
}: {
  usage: ReturnType<typeof useUsageLimits>;
  reachedUntil?: number | null;
  className?: string;
}) {
  const remaining = reachedUntil ? Math.max(0, reachedUntil - usage.now) : 0;
  if (remaining <= 0) return null;
  return (
    <Alert variant="warning" className={className}>
      <p className={usage.reachedUntil ? 'mb-2' : 'mb-0'}>
        You&apos;ve reached your course agent usage limit. You can continue in{' '}
        {formatResetInterval(remaining)}.
      </p>
      {usage.reachedUntil !== null && <UsageLimits usage={usage} className="mb-0" />}
    </Alert>
  );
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
