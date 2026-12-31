import { useQuery, useQueryClient } from '@tanstack/react-query';
import clsx from 'clsx';
import { useEffect, useState } from 'react';
import { Alert, Badge, Button, ProgressBar } from 'react-bootstrap';

import { formatDateFriendly, formatInterval } from '@prairielearn/formatter';
import { OverlayTrigger } from '@prairielearn/ui';

import { useTRPC } from '../../../trpc/course/context.js';
import type { CourseAgentBillingStatus } from '../../lib/course-agent/subscriptions.js';

const SCOUT_SETTINGS_URL = '/pl/settings#scout-plan';

type UsageLimitWindow = 'session' | 'week';

interface UsageLimitEntry {
  window: UsageLimitWindow;
  used: number;
  resetsAt: Date;
}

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
const RING_RADIUS = 7.5;
const RING_STROKE_WIDTH = 2.5;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

export const usageWindowLabel: Record<UsageLimitWindow, string> = {
  session: '5-hour limit',
  week: 'Weekly limit',
};
const LIMIT_POLL_MS = 30_000;

export function formatResetInterval(milliseconds: number) {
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
  if (summary.status === 'reached') {
    return (
      <svg width={18} height={18} viewBox="0 0 20 20" aria-hidden="true">
        <circle
          cx={10}
          cy={10}
          r={RING_RADIUS}
          fill="none"
          strokeWidth={RING_STROKE_WIDTH}
          className="course-agent-usage-ring-reached"
        />
      </svg>
    );
  }
  // Keep tiny non-zero usage visible while leaving 99% visibly short of a full ring.
  const fillFraction = summary.used > 0 ? Math.min(0.99, Math.max(0.04, summary.used)) : 0;
  return (
    <svg width={18} height={18} viewBox="0 0 20 20" aria-hidden="true">
      <circle
        cx={10}
        cy={10}
        r={RING_RADIUS}
        fill="none"
        strokeWidth={RING_STROKE_WIDTH}
        className="course-agent-usage-ring-track"
      />
      {fillFraction > 0 && (
        <circle
          cx={10}
          cy={10}
          r={RING_RADIUS}
          fill="none"
          strokeWidth={RING_STROKE_WIDTH}
          strokeLinecap="round"
          strokeDasharray={RING_CIRCUMFERENCE}
          strokeDashoffset={RING_CIRCUMFERENCE * (1 - fillFraction)}
          transform="rotate(-90 10 10)"
          className={
            summary.status === 'warning'
              ? 'course-agent-usage-ring-warning'
              : 'course-agent-usage-ring-normal'
          }
        />
      )}
    </svg>
  );
}

/** Circular usage meter beside Send that reveals a full breakdown and plan actions. */
export function UsageLimitIndicator({
  usage: { query, now },
  billing,
  timezone,
  onOpenUpgrade,
}: {
  usage: ReturnType<typeof useUsageLimits>;
  billing?: CourseAgentBillingStatus | null;
  timezone?: string;
  onOpenUpgrade?: () => void;
}) {
  const [popoverOpen, setPopoverOpen] = useState(false);

  if (!query.data || query.data.length === 0) return null;

  const { windows, primary } = summarizeUsageLimits(query.data, now);
  if (!primary) return null;

  const subscription = billing?.subscription ?? null;
  const hasInteractiveActions = Boolean(billing?.canChangePlan || billing?.canManageSubscription);
  const planBadgeText = billing?.currentPlanName;
  const paymentIssuePlanName =
    subscription?.status === 'past_due' || subscription?.status === 'unpaid'
      ? subscription.planName
      : null;
  const periodEndDate =
    subscription?.currentPeriodEnd && timezone
      ? formatDateFriendly(subscription.currentPeriodEnd, timezone, {
          dateOnly: true,
          includeTz: false,
        })
      : null;
  const pendingChangeText = periodEndDate
    ? subscription?.cancelAtPeriodEnd
      ? `Ends ${periodEndDate} · moves to ${billing?.scheduledPlanName ?? 'Free'}`
      : billing?.scheduledPlanName
        ? `Switches to ${billing.scheduledPlanName} on ${periodEndDate}`
        : null
    : null;
  const hasFooter = Boolean(
    paymentIssuePlanName || pendingChangeText || (hasInteractiveActions && billing),
  );
  const showInlineUpgrade = Boolean(
    billing?.canUpgrade && onOpenUpgrade && (!subscription || primary.status === 'reached'),
  );
  const popoverHeader = (
    <div className="d-flex align-items-center justify-content-between gap-2">
      <span>Scout usage</span>
      {planBadgeText && (
        <Badge
          bg={subscription ? 'primary-subtle' : 'secondary-subtle'}
          text={subscription ? 'primary-emphasis' : 'secondary-emphasis'}
          className="fw-normal"
        >
          {planBadgeText}
        </Badge>
      )}
    </div>
  );

  const popoverBody = (
    <>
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
      {hasFooter && (
        <div className="border-top pt-3 mt-3">
          {paymentIssuePlanName && (
            <div className="course-agent-usage-note text-warning-emphasis mb-2">
              Payment issue on your {paymentIssuePlanName} plan.
            </div>
          )}
          {pendingChangeText && (
            <div className="course-agent-usage-note text-warning-emphasis mb-2">
              {pendingChangeText}
            </div>
          )}
          {hasInteractiveActions && billing && (
            <>
              {showInlineUpgrade && onOpenUpgrade ? (
                <Button
                  type="button"
                  variant="primary"
                  className="w-100"
                  size="sm"
                  onClick={() => {
                    setPopoverOpen(false);
                    onOpenUpgrade();
                  }}
                >
                  Upgrade plan
                </Button>
              ) : (
                <Button
                  href={SCOUT_SETTINGS_URL}
                  target="_blank"
                  rel="noopener"
                  variant={billing.canChangePlan ? 'outline-primary' : 'outline-secondary'}
                  className="w-100"
                  size="sm"
                  onClick={() => setPopoverOpen(false)}
                >
                  {billing.canChangePlan ? 'Manage plan' : 'Billing settings'}{' '}
                  <i className="bi bi-box-arrow-up-right ms-1" aria-hidden="true" />
                </Button>
              )}
            </>
          )}
        </div>
      )}
    </>
  );

  return (
    <OverlayTrigger
      placement="top"
      trigger={hasInteractiveActions ? 'click' : ['hover', 'focus']}
      rootClose={hasInteractiveActions}
      show={hasInteractiveActions ? popoverOpen : undefined}
      delay={hasInteractiveActions ? undefined : { show: 100, hide: 150 }}
      popperConfig={{
        modifiers: [{ name: 'preventOverflow', options: { padding: 12 } }],
      }}
      popover={{
        header: popoverHeader,
        body: popoverBody,
        props: { className: 'course-agent-usage-popover' },
      }}
      onToggle={(nextShow) => {
        if (hasInteractiveActions) setPopoverOpen(nextShow);
        if (nextShow) void query.refetch();
      }}
    >
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="course-agent-usage-button d-inline-flex align-items-center justify-content-center"
        aria-label={formatUsageAriaLabel(primary)}
      >
        <UsageRing summary={primary} />
      </Button>
    </OverlayTrigger>
  );
}

/** Shown across conversations while a usage limit applies; disappears once it resets. */
export function UsageLimitAlert({
  usage,
  onUpgrade,
  className,
}: {
  usage: ReturnType<typeof useUsageLimits>;
  /** Set when a higher plan is available. */
  onUpgrade?: () => void;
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
      {remaining > 0 && onUpgrade && (
        <Button type="button" variant="primary" size="sm" className="mt-2" onClick={onUpgrade}>
          Upgrade plan
        </Button>
      )}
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
