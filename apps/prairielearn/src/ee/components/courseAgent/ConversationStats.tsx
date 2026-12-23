import { useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { Dropdown } from 'react-bootstrap';

import type { ConversationState } from '@prairielearn/course-agent-types';

import { useTRPC } from '../../../trpc/course/context.js';

import { UsageLimits, useUsageLimits } from './UsageLimits.js';

const currencyFormat = new Intl.NumberFormat('en-US', {
  style: 'currency',
  currency: 'USD',
  minimumFractionDigits: 3,
  maximumFractionDigits: 3,
});

export function ConversationStats({
  state,
  conversationId,
}: {
  state: ConversationState | null;
  conversationId: string;
}) {
  const [show, setShow] = useState(false);
  const trpc = useTRPC();
  // Usage is recorded every 30 seconds or so while the agent works, so refresh while open.
  const usageQuery = useQuery({
    ...trpc.courseAgent.usage.queryOptions({ conversationId }),
    enabled: show,
    refetchInterval: 5_000,
  });
  const usage = usageQuery.data;
  const missing = usageQuery.isError ? 'Unavailable' : 'Loading';
  return (
    <Dropdown drop="up" show={show} autoClose="outside" onToggle={setShow}>
      <Dropdown.Toggle variant="outline-secondary" size="sm" aria-label="Stats">
        <i className="bi bi-bar-chart" aria-hidden="true" />
        <span className="course-agent-action-label ms-1">Stats</span>
      </Dropdown.Toggle>
      {show && (
        <Dropdown.Menu align="end" className="course-agent-stats-menu p-3">
          <dl className="mb-0">
            <dt>State</dt>
            <dd>{state?.status ?? 'Connecting'}</dd>
            <dt>Time to next deadline</dt>
            <dd>
              <DeadlineCountdown key={state?.deadlineAt} deadlineAt={state?.deadlineAt ?? null} />
            </dd>
            <dt>Input tokens</dt>
            <dd>{usage?.input_tokens.toLocaleString() ?? missing}</dd>
            <dt>Cached input tokens</dt>
            <dd>{usage?.input_tokens_cache_read.toLocaleString() ?? missing}</dd>
            <dt>Cache write tokens</dt>
            <dd>{usage?.input_tokens_cache_write.toLocaleString() ?? missing}</dd>
            <dt>Output tokens</dt>
            <dd>{usage?.output_tokens.toLocaleString() ?? missing}</dd>
            <dt>Reasoning tokens</dt>
            <dd>{usage?.output_tokens_reasoning.toLocaleString() ?? missing}</dd>
            <dt>Web searches</dt>
            <dd>{usage?.web_search_calls.toLocaleString() ?? missing}</dd>
            <dt>Cost</dt>
            <dd>{usage ? currencyFormat.format(usage.cost) : missing}</dd>
            <dt>Usage limits</dt>
            <dd className="mb-0">
              <UsageLimitsInStats />
            </dd>
          </dl>
        </Dropdown.Menu>
      )}
    </Dropdown>
  );
}

function DeadlineCountdown({ deadlineAt }: { deadlineAt: string | null }) {
  const [now, setNow] = useState(Date.now);
  // Recalculate from the absolute deadline so delayed browser timers do not accumulate drift.
  useEffect(() => {
    if (!deadlineAt) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [deadlineAt]);
  if (!deadlineAt) return <>No deadline</>;
  return <>{Math.max(0, Math.ceil((Date.parse(deadlineAt) - now) / 1000))} seconds</>;
}

/** Polls the limits only while the menu is open. */
function UsageLimitsInStats() {
  // Usage is recorded every 30 seconds or so while the agent works.
  const usage = useUsageLimits({ refetchInterval: 30_000 });
  return <UsageLimits usage={usage} className="mb-0" />;
}
