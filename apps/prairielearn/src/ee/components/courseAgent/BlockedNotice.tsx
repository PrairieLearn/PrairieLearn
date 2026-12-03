import { Alert, Button } from 'react-bootstrap';

import type { ConversationState } from '@prairielearn/course-agent-types';

import { UsageLimits, formatResetInterval, useUsageLimits } from './UsageLimits.js';

const blockedMessage = {
  startup_failed:
    'The course agent could not start. Resume to clear the incomplete setup, then send a new message.',
  runtime_failed:
    "The course agent was interrupted. It may have made some changes, and its reply may be incomplete. Resume to continue; your previous message won't run again.",
  checkpoint_failed:
    "The course agent couldn't pause. Resume to try again; its changes are still there.",
  cleanup_failed: 'The course agent paused, but cleanup did not finish. Resume to finish cleanup.',
} satisfies Record<
  Exclude<Extract<ConversationState, { status: 'blocked' }>['reason'], 'usage_limit'>,
  string
>;

export function BlockedNotice({
  state,
  disabled,
  onResume,
}: {
  state: Extract<ConversationState, { status: 'blocked' }>;
  disabled: boolean;
  onResume: () => void;
}) {
  if (state.reason === 'usage_limit') {
    return <UsageLimitNotice state={state} disabled={disabled} onResume={onResume} />;
  }
  return (
    <Alert variant="warning">
      <p>{blockedMessage[state.reason]}</p>
      <ResumeButton disabled={disabled} onResume={onResume} />
    </Alert>
  );
}

/**
 * PrairieLearn's current limits decide whether Resume can clear the limit, since it can lift a
 * limit before the conversation's saved reset time or keep it past that time when another limit
 * applies. Resume asks PrairieLearn again either way.
 */
function UsageLimitNotice({
  state,
  disabled,
  onResume,
}: {
  state: Extract<ConversationState, { status: 'blocked'; reason: 'usage_limit' }>;
  disabled: boolean;
  onResume: () => void;
}) {
  const usage = useUsageLimits();
  const until = usage.reachedUntil === undefined ? Date.parse(state.retryAt) : usage.reachedUntil;
  const remaining = until === null ? 0 : Math.max(0, until - usage.now);
  return (
    <Alert variant="warning">
      <p>
        {remaining > 0
          ? `You've reached your course agent usage limit. You can continue in ${formatResetInterval(remaining)}.`
          : 'Your course agent usage limit has reset.'}
      </p>
      <UsageLimits usage={usage} className="mb-2" />
      <ResumeButton disabled={disabled || remaining > 0} onResume={onResume} />
    </Alert>
  );
}

function ResumeButton({ disabled, onResume }: { disabled: boolean; onResume: () => void }) {
  return (
    <Button variant="outline-dark" size="sm" disabled={disabled} onClick={onResume}>
      Resume
    </Button>
  );
}
