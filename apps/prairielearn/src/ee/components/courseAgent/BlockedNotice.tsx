import { Alert, Button } from 'react-bootstrap';

import type { ConversationState } from '@prairielearn/course-agent-types';

const blockedMessage = {
  startup_failed:
    'This conversation could not start. Resume to clear the incomplete setup, then send a new message.',
  runtime_failed:
    "Scout was interrupted. Some changes may have been made and the reply may be incomplete. Resume to continue; your previous message won't be run again.",
  checkpoint_failed:
    'Could not pause the session. Resume to try again; any unsaved changes are still there.',
  cleanup_failed: 'The session paused, but cleanup did not finish. Resume to finish cleanup.',
} satisfies Record<Extract<ConversationState, { status: 'blocked' }>['reason'], string>;

export function BlockedNotice({
  state,
  disabled,
  onResume,
}: {
  state: Extract<ConversationState, { status: 'blocked' }>;
  disabled: boolean;
  onResume: () => void;
}) {
  return (
    <Alert variant="warning">
      <p>{blockedMessage[state.reason]}</p>
      <Button variant="outline-dark" size="sm" disabled={disabled} onClick={onResume}>
        Resume
      </Button>
    </Alert>
  );
}
