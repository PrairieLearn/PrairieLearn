import { assertNever } from '@prairielearn/utils';

import { JobItemStatus } from '../../../../lib/serverJobProgressSocket.shared.js';
import type { GradingStatusValue } from '../assessmentQuestion.types.js';

export function GradingStatusCell({
  status,
  aiGradingStatus,
}: {
  status: GradingStatusValue;
  aiGradingStatus?: JobItemStatus;
}) {
  if (aiGradingStatus === undefined) return status;

  switch (aiGradingStatus) {
    case JobItemStatus.queued:
      return (
        <span className="d-flex align-items-center gap-2">
          <i className="bi bi-clock text-secondary" aria-hidden="true" />
          <span>Queued for AI grading</span>
        </span>
      );
    case JobItemStatus.in_progress:
      return (
        <span className="d-flex align-items-center gap-2">
          <div className="spinner-grow spinner-grow-sm text-secondary bg-secondary" role="status">
            <span className="visually-hidden">Loading...</span>
          </div>
          <span>AI grading...</span>
        </span>
      );
    case JobItemStatus.failed:
      return (
        <span className="d-flex align-items-center gap-2">
          <i className="bi bi-exclamation-octagon-fill text-danger" aria-hidden="true" />
          <span>AI grading failed</span>
        </span>
      );
    case JobItemStatus.complete:
      return (
        <span className="d-flex align-items-center gap-2">
          <i className="bi bi-check-circle-fill text-success" aria-hidden="true" />
          <span>AI grading complete</span>
        </span>
      );
    default:
      assertNever(aiGradingStatus);
  }
}
