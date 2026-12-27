import { useQuery, useQueryClient } from '@tanstack/react-query';
import clsx from 'clsx';
import { useEffect, useState } from 'react';
import { Alert } from 'react-bootstrap';

import { formatInterval } from '@prairielearn/formatter';

import { useTRPC } from '../../../trpc/course/context.js';

const windowLabel = { session: '5-hour limit', week: 'Weekly limit' };
const LIMIT_POLL_MS = 30_000;

function formatResetInterval(milliseconds: number) {
  return formatInterval(Math.ceil(milliseconds / 60_000) * 60_000, { fullPartNames: true });
}

/** Only a fresh response from PrairieLearn can lift a limit. The clock drives the display and polls. */
export function useUsageLimits({
  enabled = true,
  refetchInterval = false,
}: {
  enabled?: boolean;
  refetchInterval?: number | false;
} = {}) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const [now, setNow] = useState(Date.now);
  // Keep the Worker's hint across failed refreshes, including when switching conversations.
  const [hint, setHint] = useState<{ until: number; dataUpdatedAt: number } | null>(null);
  function reachedResets({
    data,
    dataUpdatedAt,
  }: {
    data: { used: number; resetsInMs: number }[] | undefined;
    dataUpdatedAt: number;
  }) {
    const resets =
      data?.flatMap(({ used, resetsInMs }) => (used >= 1 ? [dataUpdatedAt + resetsInMs] : [])) ??
      [];
    if (hint?.dataUpdatedAt === dataUpdatedAt) resets.push(hint.until);
    return resets;
  }
  // Update countdowns without fetching limits on every tick.
  useEffect(() => {
    if (!enabled) return;
    const timer = window.setInterval(() => setNow(Date.now()), 10_000);
    return () => window.clearInterval(timer);
  }, [enabled]);
  const query = useQuery({
    ...trpc.courseAgent.limits.queryOptions(),
    enabled,
    refetchInterval: ({ state }) => {
      const resets = reachedResets(state);
      if (!resets.length) return refetchInterval;
      // Check at each reset and periodically in case the instructor's limit is raised.
      const remaining = Math.min(...resets) - Date.now();
      return remaining > 0 ? Math.min(remaining, LIMIT_POLL_MS) : LIMIT_POLL_MS;
    },
  });
  const refresh = (retryAt?: string | null) => {
    const queryKey = trpc.courseAgent.limits.queryKey();
    if (retryAt) {
      // The cache may already contain a result that React hasn't rendered yet.
      const dataUpdatedAt = queryClient.getQueryState(queryKey)?.dataUpdatedAt ?? 0;
      setHint({ until: Date.parse(retryAt), dataUpdatedAt });
    }
    // An in-flight request may predate the Worker's decision.
    void queryClient
      .cancelQueries({ queryKey })
      .then(() => queryClient.invalidateQueries({ queryKey }));
  };
  const pending = hint?.dataUpdatedAt === query.dataUpdatedAt;
  const reached = reachedResets(query);
  const reachedUntil = reached.length ? Math.max(...reached) : null;
  return { query, now: Math.max(now, query.dataUpdatedAt), reachedUntil, pending, refresh };
}

/** Shown across conversations while a usage limit applies; disappears once it resets. */
export function UsageLimitAlert({
  usage,
  className,
}: {
  usage: ReturnType<typeof useUsageLimits>;
  className?: string;
}) {
  if (usage.reachedUntil === null) return null;
  const remaining = usage.reachedUntil - usage.now;
  const showDetails = !usage.pending && remaining > 0;
  return (
    <Alert variant="warning" className={className}>
      <p className={showDetails ? 'mb-2' : 'mb-0'}>
        You&apos;ve reached your Scout usage limit.{' '}
        {remaining > 0
          ? `You can continue in ${formatResetInterval(remaining)}.`
          : 'Scout will check again shortly.'}
      </p>
      {showDetails && <UsageLimits usage={usage} className="mb-0" />}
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
      {query.data.map(({ window, used, resetsInMs }) => {
        const remaining = query.dataUpdatedAt + resetsInMs - now;
        const percent = Math.min(100, Math.floor(used * 100));
        const percentText = percent === 0 && used > 0 ? '<1%' : `${percent}%`;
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
