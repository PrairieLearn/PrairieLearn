import { clsx } from 'clsx';
import Alert from 'react-bootstrap/Alert';
import Button from 'react-bootstrap/Button';

import { getAppError, renderAppError } from '@prairielearn/trpc/client';

import type { ManualGradingDraftsError } from '../../../../trpc/assessmentQuestion/manual-grading-drafts.js';
import type { DraftStatus, GradingDraftQueue } from '../utils/gradingDraftQueue.js';

import type { InstanceQuestionGradingPanelProps } from './InstanceQuestionGradingPanel.types.js';

export function GradingDraftStatus({
  data,
  status,
  queue,
  onDiscard,
  onRetry,
  discardError,
}: {
  data: InstanceQuestionGradingPanelProps;
  status: DraftStatus;
  queue: GradingDraftQueue;
  onDiscard: () => void;
  onRetry: () => Promise<void>;
  discardError: Error | null;
}) {
  const published = data.draft?.published;
  const error =
    getAppError<ManualGradingDraftsError['Discard']>(discardError) ??
    getAppError<ManualGradingDraftsError['Save']>(status.error);
  const current = data.instanceQuestion;
  const rubric = data.submission.rubricGrading;
  const selected = data.rubricData?.items.filter((item) => rubric?.rubricItems?.[item.id]?.score);

  function confirmDiscard() {
    const message =
      'Discard all pending changes to this grade, including feedback and annotations?';
    // oxlint-disable-next-line no-alert -- A shared draft can contain another grader's edits.
    if (window.confirm(message)) onDiscard();
  }

  return (
    <li className={clsx('list-group-item', status.changed && 'bg-warning-subtle')}>
      <div
        className="d-flex align-items-center flex-wrap gap-2"
        role="status"
        aria-label="Grading status"
      >
        <strong className="me-auto">
          {status.changed ? 'Pending changes' : published ? 'Graded' : 'Ungraded'}
        </strong>
        {!error && !status.stale && (status.saving || status.changed) && (
          <span className="small text-body-secondary">
            {status.saving ? 'Saving…' : 'Draft saved'}
          </span>
        )}
      </div>
      <p className="small mb-0 mt-1">
        {published
          ? status.changed
            ? 'The student will still see the previous grade and feedback until a new grade is submitted.'
            : 'Edits will stay private until you grade the submission again.'
          : 'Only course staff can see your work until you submit the grade.'}
      </p>
      {status.stale && (
        <Alert variant="warning" className="mt-2 mb-0">
          <strong>The grade or rubric changed.</strong>
          <p className="my-1">
            Compare the current result below with your draft before continuing.
          </p>
          <div>
            Current score: {current.manualPoints + current.autoPoints} /{' '}
            {data.assessmentQuestion.maxPoints}
          </div>
          {selected && selected.length > 0 && (
            <ul className="mb-1">
              {selected.map((item) => (
                <li
                  key={item.id}
                  // The server renders rubric descriptions through the Markdown sanitizer.
                  // oxlint-disable-next-line react/no-danger
                  dangerouslySetInnerHTML={{ __html: item.descriptionRendered }}
                />
              ))}
            </ul>
          )}
          <div className="text-break mb-2">{data.submission.feedback || 'No written feedback'}</div>
          <Button
            type="button"
            size="sm"
            variant="outline-dark"
            onClick={() => void queue.flush(true).catch(() => {})}
          >
            Keep reviewed draft
          </Button>
        </Alert>
      )}
      {error && (
        <Alert variant="danger" className="mt-2 mb-0">
          <div>{renderAppError(error, { UNKNOWN: ({ message }) => message })}</div>
          {!discardError && !status.stale && (
            <Button
              type="button"
              variant="outline-danger"
              size="sm"
              className="mt-2"
              onClick={() => void onRetry().catch(() => {})}
            >
              Retry
            </Button>
          )}
        </Alert>
      )}
      {status.changed && (
        <Button
          type="button"
          variant="outline-danger"
          size="sm"
          className="mt-2"
          onClick={confirmDiscard}
        >
          Discard changes
        </Button>
      )}
    </li>
  );
}
