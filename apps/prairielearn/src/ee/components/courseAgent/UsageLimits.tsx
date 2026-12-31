import { useQuery, useQueryClient } from '@tanstack/react-query';
import clsx from 'clsx';
import { type KeyboardEvent, useEffect, useState } from 'react';
import { Alert, Button, ProgressBar } from 'react-bootstrap';

import { formatInterval } from '@prairielearn/formatter';
import { OverlayTrigger } from '@prairielearn/ui';

import { useTRPC } from '../../../trpc/course/context.js';

type UsageLimitEntry = NonNullable<ReturnType<typeof useUsageLimits>['query']['data']>[number];
type UsageLimitWindow = UsageLimitEntry['window'];

type UsageLimitStatus = 'normal' | 'warning' | 'reached';

interface UsageLimitSummary {
  window: UsageLimitWindow;
  used: number;
  percent: number;
  percentText: string;
  remainingMs: number;
  status: UsageLimitStatus;
}

const WARNING_THRESHOLD = 0.75;
const usageWindowLabel: Record<UsageLimitWindow, string> = {
  session: '5-hour limit',
  week: 'Weekly limit',
};
const LIMIT_POLL_MS = 30_000;

function formatResetInterval(milliseconds: number) {
  return formatInterval(Math.ceil(milliseconds / 60_000) * 60_000, { fullPartNames: true });
}

export function summarizeUsageLimit(
  { window, used, resetsAt }: UsageLimitEntry,
  now: number,
): UsageLimitSummary {
  const remainingMs = Math.max(0, resetsAt.getTime() - now);
  const percent = Math.min(100, Math.floor(used * 100));
  const percentText = used >= 1 ? '100%' : percent > 0 ? `${percent}%` : used > 0 ? '<1%' : '0%';
  const status: UsageLimitStatus =
    used >= 1 ? 'reached' : used >= WARNING_THRESHOLD ? 'warning' : 'normal';
  return { window, used, percent, percentText, remainingMs, status };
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
    primary = windows.reduce((highest, entry) => (entry.used > highest.used ? entry : highest));
  }
  return { windows, primary };
}

function formatUsageAriaLabel(summary: UsageLimitSummary) {
  if (summary.status === 'reached') {
    const reset =
      summary.remainingMs > 0 ? `, resets in ${formatResetInterval(summary.remainingMs)}` : '';
    return `Scout usage: ${usageWindowLabel[summary.window]} reached${reset}`;
  }
  if (summary.used === 0) {
    return 'Scout usage: 0% used';
  }
  return `Scout usage: ${usageWindowLabel[summary.window]} ${summary.percentText} used`;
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
    data: { used: number; resetsAt: Date }[] | undefined;
    dataUpdatedAt: number;
  }) {
    const resets =
      data?.flatMap(({ used, resetsAt }) => (used >= 1 ? [resetsAt.getTime()] : [])) ?? [];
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
  return { query, now, reachedUntil, pending, refresh };
}

function UsageRing({ summary }: { summary: UsageLimitSummary }) {
  // Reserve a visible arc for tiny usage and a gap until the limit is reached.
  const fill = summary.status === 'reached' ? 1 : Math.min(0.97, Math.max(0.04, summary.used));
  return (
    <svg
      width={18}
      height={18}
      viewBox="0 0 20 20"
      fill="none"
      strokeWidth={2.5}
      aria-hidden="true"
    >
      <circle cx={10} cy={10} r={7.5} className="course-agent-usage-ring-track" />
      {summary.used > 0 && (
        <circle
          cx={10}
          cy={10}
          r={7.5}
          pathLength={1}
          strokeDasharray={1}
          strokeDashoffset={1 - fill}
          transform="rotate(-90 10 10)"
          className={`course-agent-usage-ring-${summary.status}`}
        />
      )}
    </svg>
  );
}

/** Show the most constrained usage window beside the composer actions. */
export function UsageLimitIndicator() {
  const { query, now } = useUsageLimits({ refetchInterval: 30_000 });
  const [open, setOpen] = useState(false);
  const { windows, primary } = summarizeUsageLimits(query.data ?? [], now);
  if (!primary) return null;

  // In narrow windows, keep Escape from also closing the Scout panel; rootClose hides the popover.
  const keepScoutOpen = (event: KeyboardEvent) => {
    if (open && event.key === 'Escape') event.preventDefault();
  };

  const popoverBody = (
    <div className="d-flex flex-column gap-3">
      {windows.map((entry) => (
        <div key={entry.window}>
          <div className="d-flex align-items-baseline justify-content-between gap-2 mb-1 small">
            <span className="fw-medium">{usageWindowLabel[entry.window]}</span>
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
            aria-label={`${usageWindowLabel[entry.window]}: ${entry.percentText} used`}
          />
          {entry.remainingMs > 0 && entry.used > 0 && (
            <div className="course-agent-usage-note text-body-secondary mt-1">
              Resets in {formatResetInterval(entry.remainingMs)}
            </div>
          )}
        </div>
      ))}
    </div>
  );
  return (
    <OverlayTrigger
      // In narrow windows, Scout is a modal and pulls focus back from anything outside it.
      container={() => document.getElementById('course-agent-panel')}
      placement="top"
      trigger="click"
      popperConfig={{ modifiers: [{ name: 'preventOverflow', options: { padding: 12 } }] }}
      popover={{
        header: 'Scout usage',
        body: popoverBody,
        props: {
          className: 'course-agent-usage-popover',
          onKeyDown: keepScoutOpen,
        },
      }}
      show={open}
      rootClose
      onToggle={(nextShow) => {
        setOpen(nextShow);
        if (nextShow) void query.refetch();
      }}
    >
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="course-agent-usage-button d-inline-flex align-items-center justify-content-center"
        aria-label={formatUsageAriaLabel(primary)}
        // Focus stays on this button until the popover finishes opening.
        onKeyDown={keepScoutOpen}
      >
        <UsageRing summary={primary} />
      </Button>
    </OverlayTrigger>
  );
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
      {query.data.map((limit) => {
        const entry = summarizeUsageLimit(limit, now);
        return (
          <li key={entry.window}>
            {usageWindowLabel[entry.window]}: {entry.percentText} used
            {entry.remainingMs > 0 &&
              entry.used > 0 &&
              `, resets in ${formatResetInterval(entry.remainingMs)}`}
          </li>
        );
      })}
    </ul>
  );
}
