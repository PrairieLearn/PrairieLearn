import { Alert, Button } from 'react-bootstrap';

import type { ConversationState } from '@prairielearn/course-agent-types';

import type { CourseAgentBillingStatus } from '../../lib/course-agent/subscriptions.js';

import {
  formatResetInterval,
  summarizeUsageLimits,
  usageWindowLabel,
  useUsageLimits,
} from './UsageLimits.js';

const blockedMessage = {
  startup_failed:
    'This conversation could not start. Resume to clear the incomplete setup, then send a new message.',
  runtime_failed:
    "Scout was interrupted. Some changes may have been made and the reply may be incomplete. Resume to continue; your previous message won't be run again.",
  checkpoint_failed:
    'Could not pause the session. Resume to try again; any unsaved changes are still there.',
  cleanup_failed: 'The session paused, but cleanup did not finish. Resume to finish cleanup.',
} satisfies Record<
  Exclude<Extract<ConversationState, { status: 'blocked' }>['reason'], 'usage_limit'>,
  string
>;

export function BlockedNotice({
  state,
  disabled,
  billing,
  onOpenUpgrade,
  onResume,
}: {
  state: Extract<ConversationState, { status: 'blocked' }>;
  disabled: boolean;
  billing?: CourseAgentBillingStatus | null;
  onOpenUpgrade?: () => void;
  onResume: () => void;
}) {
  if (state.reason === 'usage_limit') {
    return (
      <UsageLimitNotice
        state={state}
        disabled={disabled}
        billing={billing}
        onOpenUpgrade={onOpenUpgrade}
        onResume={onResume}
      />
    );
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
  billing,
  onOpenUpgrade,
  onResume,
}: {
  state: Extract<ConversationState, { status: 'blocked'; reason: 'usage_limit' }>;
  disabled: boolean;
  billing?: CourseAgentBillingStatus | null;
  onOpenUpgrade?: () => void;
  onResume: () => void;
}) {
  const usage = useUsageLimits();
  const until = usage.reachedUntil === undefined ? Date.parse(state.retryAt) : usage.reachedUntil;
  const remaining = until === null ? 0 : Math.max(0, until - usage.now);
  const canUpgrade = Boolean(remaining > 0 && billing?.canUpgrade && onOpenUpgrade);
  const { primary } = summarizeUsageLimits(usage.query.data ?? [], usage.now);
  const reachedLabel =
    primary?.status === 'reached' ? usageWindowLabel[primary.window] : 'Scout usage limit';

  return (
    <Alert variant="warning">
      {remaining > 0 ? (
        <>
          <div className="fw-semibold mb-1">{reachedLabel} reached</div>
          <p className={canUpgrade ? 'mb-2' : 'mb-0'}>
            Resets in {formatResetInterval(remaining)}.
            {canUpgrade && ' Upgrade your plan to continue now with higher limits.'}
          </p>
          {canUpgrade && onOpenUpgrade && (
            <Button type="button" variant="primary" size="sm" onClick={onOpenUpgrade}>
              Upgrade plan
            </Button>
          )}
        </>
      ) : (
        <>
          <p className="mb-2">Your Scout usage limit has reset.</p>
          <ResumeButton disabled={disabled} onResume={onResume} />
        </>
      )}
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
