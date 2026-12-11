import { useQuery } from '@tanstack/react-query';
import clsx from 'clsx';
import { useEffect, useState } from 'react';
import { Dropdown, ProgressBar } from 'react-bootstrap';

import { formatInterval } from '@prairielearn/formatter';

import { useTRPC } from '../../../trpc/course/context.js';

type UsageLimitWindow = 'session' | 'week';

interface UsageLimitEntry {
  window: UsageLimitWindow;
  used: number;
  resetsAt: Date;
}

type UsageLimitStatus = 'normal' | 'warning' | 'reached';

interface UsageLimitSummary {
  window: UsageLimitWindow;
  effectiveUsed: number;
  percent: number;
  percentText: string;
  remainingMs: number;
  status: UsageLimitStatus;
}

const WARNING_THRESHOLD = 0.8;

const windowLabel: Record<UsageLimitWindow, string> = {
  session: '5-hour limit',
  week: 'Weekly limit',
};

const compactWindowLabel: Record<UsageLimitWindow, string> = {
  session: '5-hour usage',
  week: 'Weekly usage',
};

export function formatResetInterval(milliseconds: number, { compact = false } = {}) {
  return formatInterval(Math.ceil(milliseconds / 60_000) * 60_000, {
    fullPartNames: !compact,
  });
}

export function summarizeUsageLimit(limit: UsageLimitEntry, now: number): UsageLimitSummary {
  const remainingMs = Math.max(0, limit.resetsAt.getTime() - now);
  // A window that has ended resets in full, as PrairieLearn will see it on the next request.
  const effectiveUsed = remainingMs > 0 ? Math.max(0, limit.used) : 0;
  const percent = Math.min(100, Math.floor(effectiveUsed * 100));
  const percentText =
    effectiveUsed >= 1 ? '100%' : percent > 0 ? `${percent}%` : effectiveUsed > 0 ? '<1%' : '0%';
  const status: UsageLimitStatus =
    effectiveUsed >= 1 ? 'reached' : effectiveUsed >= WARNING_THRESHOLD ? 'warning' : 'normal';
  return { window: limit.window, effectiveUsed, percent, percentText, remainingMs, status };
}

export function summarizeUsageLimits(limits: readonly UsageLimitEntry[], now: number) {
  const windows = limits.map((limit) => summarizeUsageLimit(limit, now));
  const reached = windows.filter((entry) => entry.status === 'reached');
  let primary: UsageLimitSummary | null = null;
  if (reached.length > 0) {
    // When both limits are reached, Scout stays limited until the later reset.
    primary = reached.reduce((latest, entry) =>
      entry.remainingMs > latest.remainingMs ? entry : latest,
    );
  } else if (windows.length > 0) {
    primary = windows.reduce((highest, entry) =>
      entry.effectiveUsed > highest.effectiveUsed ? entry : highest,
    );
  }
  return { windows, primary };
}

function formatCompactSummary(summary: UsageLimitSummary) {
  if (summary.status === 'reached') {
    return `${windowLabel[summary.window]} reached · resets in ${formatResetInterval(summary.remainingMs, { compact: true })}`;
  }
  if (summary.status === 'warning') {
    return `${compactWindowLabel[summary.window]}: ${summary.percentText} · resets in ${formatResetInterval(summary.remainingMs, { compact: true })}`;
  }
  if (summary.effectiveUsed === 0) {
    return 'Scout usage: 0%';
  }
  return `${compactWindowLabel[summary.window]}: ${summary.percentText}`;
}

/**
 * The user's usage limits from PrairieLearn, and the current time for their countdowns.
 * `reachedUntil` is when every reached limit has reset, or null if none is reached; it is
 * undefined until the limits load.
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
  // Limits cached from before the user was blocked may predate the limit, so only a successful
  // fetch since this mounted decides whether one is reached; a failed one keeps the cached data.
  const reached = (query.isFetchedAfterMount && query.isSuccess ? query.data : undefined)?.flatMap(
    ({ used, resetsAt }) => (used >= 1 && resetsAt.getTime() > now ? [resetsAt.getTime()] : []),
  );
  const reachedUntil = reached && (reached.length > 0 ? Math.max(...reached) : null);
  return { query, now, reachedUntil };
}

/** Compact usage meter shown below the composer, opening a breakdown of all usage windows. */
export function UsageLimitIndicator({
  usage: { query, now },
}: {
  usage: ReturnType<typeof useUsageLimits>;
}) {
  const [show, setShow] = useState(false);
  if (!query.data || query.data.length === 0) return null;

  const { windows, primary } = summarizeUsageLimits(query.data, now);
  if (!primary) return null;

  return (
    <Dropdown
      drop="up"
      align="end"
      show={show}
      autoClose="outside"
      className="mt-2"
      onToggle={(nextShow) => {
        setShow(nextShow);
        if (nextShow) void query.refetch();
      }}
    >
      <Dropdown.Toggle
        variant="ghost"
        size="sm"
        className={clsx(
          'course-agent-usage-toggle w-100 d-flex align-items-center justify-content-between gap-2 px-2 py-1 border-0 rounded-2',
          primary.status === 'reached'
            ? 'course-agent-usage-reached'
            : primary.status === 'warning'
              ? 'course-agent-usage-warning'
              : 'text-body-secondary',
        )}
      >
        <span className="d-flex align-items-center gap-2" style={{ minWidth: 0 }}>
          <span
            className="course-agent-usage-track flex-shrink-0 rounded-pill overflow-hidden"
            aria-hidden="true"
          >
            <span
              className={clsx(
                'd-block h-100 rounded-pill',
                primary.status === 'reached'
                  ? 'bg-danger'
                  : primary.status === 'warning'
                    ? 'bg-warning'
                    : 'bg-secondary',
              )}
              style={{ width: `${primary.percent}%` }}
            />
          </span>
          <span className="text-truncate">{formatCompactSummary(primary)}</span>
        </span>
        <i
          className={clsx('bi flex-shrink-0', show ? 'bi-chevron-down' : 'bi-chevron-up')}
          aria-hidden="true"
        />
      </Dropdown.Toggle>
      <Dropdown.Menu className="w-100 p-3 shadow-sm">
        <div className="fw-semibold small mb-2">Scout usage</div>
        <div className="d-flex flex-column gap-3">
          {windows.map((entry) => (
            <div key={entry.window}>
              <div className="d-flex align-items-baseline justify-content-between gap-2 mb-1 small">
                <span className="fw-medium">{windowLabel[entry.window]}</span>
                <span
                  className={clsx(
                    'course-agent-status-time',
                    entry.status === 'reached'
                      ? 'text-danger-emphasis fw-semibold'
                      : entry.status === 'warning'
                        ? 'text-warning-emphasis fw-semibold'
                        : 'text-body-secondary',
                  )}
                >
                  {entry.percentText} used
                </span>
              </div>
              <ProgressBar
                now={entry.percent}
                variant={
                  entry.status === 'reached'
                    ? 'danger'
                    : entry.status === 'warning'
                      ? 'warning'
                      : 'primary'
                }
                className="course-agent-usage-bar"
                aria-label={`${windowLabel[entry.window]}: ${entry.percentText} used`}
              />
              <div className="course-agent-usage-note text-body-secondary mt-1">
                {entry.remainingMs > 0 && entry.effectiveUsed > 0
                  ? `Resets in ${formatResetInterval(entry.remainingMs)}`
                  : 'No usage in this window'}
              </div>
            </div>
          ))}
        </div>
        <div className="course-agent-usage-note text-body-secondary border-top pt-2 mt-3">
          Usage is shared across all your courses.
        </div>
      </Dropdown.Menu>
    </Dropdown>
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
      {query.data.map((limit) => {
        const entry = summarizeUsageLimit(limit, now);
        return (
          <li key={entry.window}>
            {windowLabel[entry.window]}: {entry.percentText} used
            {entry.remainingMs > 0 &&
              entry.effectiveUsed > 0 &&
              `, resets in ${formatResetInterval(entry.remainingMs)}`}
          </li>
        );
      })}
    </ul>
  );
}
