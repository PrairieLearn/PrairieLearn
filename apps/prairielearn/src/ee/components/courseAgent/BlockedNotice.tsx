import { Alert, Button } from 'react-bootstrap';

import type { ConversationState } from '@prairielearn/course-agent-types';

import { UsageLimits, formatResetInterval, useUsageLimits } from './UsageLimits.js';

const blockedMessage = {
  startup_failed:
    'This conversation could not start. Resume to clear the incomplete setup, then send a new message.',
  runtime_failed:
    "Scout was interrupted. Some changes may have been made and the reply may be incomplete. Resume to continue; your previous message won't be run again.",
  checkpoint_failed:
    'Could not pause the session. Resume to try again; any unsaved changes are still there.',
  cleanup_failed: 'The session paused, but cleanup did not finish. Resume to finish cleanup.',
} satisfies Record<
  Exclude<
    Extract<ConversationState, { status: 'blocked' }>['reason'],
    'usage_limit' | 'access_denied'
  >,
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
  if (state.reason === 'access_denied') {
    return (
      <Alert variant="warning">
        You can’t send messages in this conversation. Scout requires the Viewer course role or
        higher.
      </Alert>
    );
  }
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

/** PrairieLearn can lift a limit before the saved reset time, or keep one past it. */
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
          ? `You've reached your Scout usage limit. You can continue in ${formatResetInterval(remaining)}.`
          : 'Your Scout usage limit has reset.'}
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
