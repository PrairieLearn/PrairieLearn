import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import clsx from 'clsx';
import { type ReactNode, Suspense, lazy, useState } from 'react';
import { Alert, Button, Modal, Spinner } from 'react-bootstrap';

import type { CourseActionResult, RequestChangesResult } from '@prairielearn/course-agent-types';
import { getAppError } from '@prairielearn/trpc/client';
import { AppErrorAlert } from '@prairielearn/trpc/react';

import { useTRPC } from '../../../trpc/course/context.js';
import type { CourseAgentError } from '../../../trpc/course/course-agent.js';
import type { ReviewDiffFile } from '../../lib/course-agent/review-diff.js';

import { AutoApproveModal } from './AutoApproveModal.js';

// The diff renderer and its syntax highlighter are only needed once the review is opened.
const LazyReviewDiff = lazy(() =>
  import('./ReviewDiff.js').then(
    (module) => module,
    () => ({ default: ReviewDiffLoadError }),
  ),
);

function ReviewDiffLoadError() {
  return (
    <Alert variant="danger" className="m-3">
      Could not load the changes. Reload this page to try again.
    </Alert>
  );
}

export function ReviewCard({
  conversationId,
  reviewId,
  action: actionName,
  autoApproving,
  onAlwaysApprove,
}: {
  conversationId: string;
  reviewId: string;
  /** For an action request, the action's name, known before the request loads. */
  action?: string;
  /** This review is being approved automatically. */
  autoApproving: boolean;
  /** The instructor approved this review and turned on auto-approve for the conversation. */
  onAlwaysApprove: () => void;
}) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const [showChanges, setShowChanges] = useState(false);
  const [confirmingAlways, setConfirmingAlways] = useState(false);
  const reviewInput = { conversationId, reviewId };
  const review = useQuery({
    ...trpc.courseAgent.getReview.queryOptions(reviewInput),
    retry: false,
    // PrairieLearn downloads the whole review on each fetch, so don't refetch on focus.
    staleTime: Infinity,
    gcTime: 0,
    // Saving runs in the background; poll until it records a result.
    refetchInterval: (query) => {
      const data = query.state.data;
      return data?.status === 'decided' && !data.result ? 2000 : false;
    },
  });
  const invalidate = () =>
    queryClient.invalidateQueries({ queryKey: trpc.courseAgent.getReview.queryKey(reviewInput) });
  const decision = useMutation({
    ...trpc.courseAgent.postReviewDecision.mutationOptions(),
    retry: false,
    onSettled: invalidate,
  });
  const data = review.data;
  const failure =
    getAppError<CourseAgentError['GetReview']>(review.error) ??
    getAppError<CourseAgentError['PostReviewDecision']>(decision.error);
  const pending = data?.status === 'pending' && data.kind === 'changes' ? data : null;
  const action = data && 'kind' in data && data.kind === 'action' ? data : null;
  const decide = (value: 'approved' | 'denied') =>
    decision.mutate({ conversationId, reviewId, decision: value });
  const approveAlways = () =>
    decision.mutate(
      { conversationId, reviewId, decision: 'approved' },
      { onSuccess: onAlwaysApprove },
    );
  const actionsDisabled = !pending || decision.isPending;
  const canApprove = !!pending?.diff.files;
  const decided = data?.status === 'decided' && data.kind === 'changes' ? data : null;
  const approving = decision.isPending && decision.variables.decision === 'approved';
  // Approved changes are being saved, which shows in place of the choices.
  const saving = (!!decided && !decided.result) || approving;
  // A result that arrives while the card is open eases in; one loaded with history is just shown.
  const [sawUndecided, setSawUndecided] = useState(false);
  const undecided =
    pending || saving || (action && !(action.status === 'decided' && action.result));
  if (undecided && !sawUndecided) setSawUndecided(true);
  const autoApproveModal = (
    <AutoApproveModal
      show={confirmingAlways}
      onHide={() => setConfirmingAlways(false)}
      onConfirm={() => {
        setConfirmingAlways(false);
        approveAlways();
      }}
    />
  );
  const name = action?.action ?? actionName;
  const noun = name === undefined ? 'review' : 'request';
  const notices = (
    <>
      {data?.status === 'unavailable' && (
        <p className="mb-0">This {noun} is no longer available.</p>
      )}
      {/* A diff can fail transiently, for example while the course is locked by another save. */}
      {(review.isError || pending?.diff.error) && (
        <Button size="sm" variant="outline-secondary" onClick={() => void review.refetch()}>
          Reload {noun}
        </Button>
      )}
      {pending?.diff.error && (
        <Alert variant="danger" className="mb-0 w-100">
          {pending.diff.error}
        </Alert>
      )}
      {failure && (
        <AppErrorAlert
          className="mb-0 w-100"
          error={failure}
          render={{ UNKNOWN: ({ message }) => message }}
        />
      )}
    </>
  );
  if (name !== undefined) {
    return (
      <div className="card bg-body-tertiary">
        {action ? (
          <ActionReview
            name={name}
            sentence={action.sentence}
            description={action.description}
            input={action.input}
            decided={action.status === 'decided' ? action : null}
            running={approving}
            entering={sawUndecided}
            disabled={decision.isPending}
            onDecision={decide}
            onApproveAlways={() => setConfirmingAlways(true)}
          >
            {notices}
          </ActionReview>
        ) : (
          <CardBody>
            {review.isPending && (
              <StatusLine className="small text-body-secondary">
                Loading <code>{name}</code>…
              </StatusLine>
            )}
            {notices}
          </CardBody>
        )}
        {autoApproveModal}
      </div>
    );
  }
  // Wait until the review loads before rendering file-change controls, since a fallback card
  // created from lifecycle.reviewId does not yet know whether the review is changes or an action.
  const showActions = !!pending && !autoApproving && !saving;
  const hasNotices = review.isError || !!pending?.diff.error || !!failure;
  return (
    <div className="card bg-body-tertiary">
      {showActions ? (
        <ReviewActions
          disabled={actionsDisabled}
          canApprove={canApprove}
          files={pending.diff.files}
          onViewChanges={() => setShowChanges(true)}
          onDecision={decide}
          onApproveAlways={() => setConfirmingAlways(true)}
        >
          {hasNotices && <CardBody>{notices}</CardBody>}
        </ReviewActions>
      ) : (
        <CardBody>
          {decided?.autoApproved && <AutoApprovedNote />}
          {decided?.result ? (
            <ReviewResult result={decided.result} entering={sawUndecided} />
          ) : saving ? (
            <StatusLine className="course-agent-fade">Saving and syncing…</StatusLine>
          ) : autoApproving ? (
            <StatusLine>Approving automatically…</StatusLine>
          ) : (
            review.isPending && (
              <StatusLine className="small text-body-secondary">Loading…</StatusLine>
            )
          )}
          {notices}
        </CardBody>
      )}
      <ReviewChangesModal
        id={reviewId}
        show={showChanges}
        files={pending?.diff.files ?? null}
        error={pending?.diff.error ? <Alert variant="danger">{pending.diff.error}</Alert> : null}
        actionsDisabled={actionsDisabled}
        canApprove={canApprove}
        onHide={() => setShowChanges(false)}
        onDecision={(value) => {
          decide(value);
          setShowChanges(false);
        }}
        onApproveAlways={() => {
          setShowChanges(false);
          setConfirmingAlways(true);
        }}
      />
      {autoApproveModal}
    </div>
  );
}

/** An action request: what the agent wants to run, then the instructor's choice or its outcome. */
function ActionReview({
  name,
  sentence,
  description,
  input,
  decided,
  running,
  entering,
  disabled,
  children,
  onDecision,
  onApproveAlways,
}: {
  name: string;
  /** What this request does, in one plain sentence. */
  sentence: string | null;
  description: string | null;
  input: Record<string, unknown> | null;
  decided: { autoApproved: boolean; result: CourseActionResult | null } | null;
  /** The instructor approved it here, and it is running. */
  running: boolean;
  /** Whether the outcome arrived while the card was open, so it eases in. */
  entering: boolean;
  disabled: boolean;
  /** Notices about the request. */
  children: ReactNode;
  onDecision: (decision: 'approved' | 'denied') => void;
  onApproveAlways: () => void;
}) {
  const code = <code>{name}</code>;
  // The exact input stays available after the decision, so an uncertain outcome can be checked.
  const inputDetails = input && (
    // Open while the instructor decides, since it is what they approve.
    <details className="small w-100" open={!decided && !running}>
      <summary>Input</summary>
      {/* Wraps long values but keeps every space, since inputs differing only in spacing differ. */}
      <ScrollableOutput
        label="Action input"
        text={JSON.stringify(input, null, 2)}
        maxHeight="12rem"
        className="mt-1"
        wrap
      />
    </details>
  );
  if (decided || running) {
    return (
      <CardBody>
        {decided?.autoApproved && <AutoApprovedNote />}
        {decided?.result ? (
          <ActionResultStatus name={code} result={decided.result} entering={entering} />
        ) : (
          <StatusLine className="course-agent-fade">Running {code}…</StatusLine>
        )}
        {inputDetails}
        {children}
      </CardBody>
    );
  }
  return (
    <>
      <CardBody>
        <p className="small d-flex align-items-baseline gap-2 mb-0 mw-100">
          <i className="bi bi-lightning text-body-secondary" aria-hidden="true" />
          <span className="text-break">
            {sentence ? (
              <>
                <span className="fw-semibold">{sentence}</span>{' '}
                <span className="text-body-secondary">({code})</span>
              </>
            ) : (
              <>Scout would like to run {code}.</>
            )}
          </span>
        </p>
        {!sentence && description && (
          <p className="small text-body-secondary text-break mw-100 mb-0">{description}</p>
        )}
        {inputDetails}
        {children}
      </CardBody>
      <CardDecisionButtons
        disabled={disabled}
        canApprove
        onDecision={onDecision}
        onApproveAlways={onApproveAlways}
      />
    </>
  );
}

function ActionResultStatus({
  name,
  result,
  entering,
}: {
  name: ReactNode;
  result: CourseActionResult;
  entering: boolean;
}) {
  const outcome = result.decision === 'approved' ? result.outcome : null;
  return (
    <div className={clsx('w-100', entering && 'course-agent-fade')}>
      <p className="d-flex align-items-baseline gap-2 mb-0" role="status">
        {result.decision === 'denied' ? (
          <i className="bi bi-x-circle text-body-secondary" aria-hidden="true" />
        ) : outcome?.status === 'succeeded' ? (
          <i className="bi bi-check-circle-fill text-success" aria-hidden="true" />
        ) : outcome?.status === 'failed' ? (
          <i className="bi bi-x-circle-fill text-danger" aria-hidden="true" />
        ) : (
          <i className="bi bi-question-circle-fill text-warning" aria-hidden="true" />
        )}
        <span className="text-break">
          {result.decision === 'denied' ? (
            <>Denied {name}.</>
          ) : outcome?.status === 'succeeded' ? (
            outcome.summary
          ) : outcome?.status === 'failed' ? (
            <>{name} failed, so nothing was changed.</>
          ) : (
            <>
              PrairieLearn did not confirm whether {name} ran. It may still be running or may have
              already finished—check the affected items before trying again.
            </>
          )}
        </span>
      </p>
      {outcome?.status === 'failed' && (
        <details className="mt-2">
          <summary>Error</summary>
          <ScrollableOutput
            label="Action error"
            text={outcome.message.trim() || '(no output)'}
            className="mt-2"
            wrap
          />
        </details>
      )}
    </div>
  );
}

interface DecisionButtonsProps {
  disabled: boolean;
  canApprove: boolean;
  size?: 'sm';
  onDecision: (decision: 'approved' | 'denied') => void;
  onApproveAlways: () => void;
}

function DecisionButtons({
  disabled,
  canApprove,
  size,
  onDecision,
  onApproveAlways,
}: DecisionButtonsProps) {
  return (
    <>
      <Button
        variant="outline-danger"
        size={size}
        disabled={disabled}
        onClick={() => onDecision('denied')}
      >
        Deny
      </Button>
      <Button
        variant="outline-primary"
        size={size}
        disabled={disabled || !canApprove}
        onClick={onApproveAlways}
      >
        Always approve
      </Button>
      <Button size={size} disabled={disabled || !canApprove} onClick={() => onDecision('approved')}>
        Approve
      </Button>
    </>
  );
}

function CardDecisionButtons(props: DecisionButtonsProps) {
  return (
    <div className="d-flex flex-wrap justify-content-end gap-2 px-2 pb-2">
      <DecisionButtons size="sm" {...props} />
    </div>
  );
}

function CardBody({ children }: { children: ReactNode }) {
  return <div className="card-body d-flex flex-column align-items-start gap-2 p-2">{children}</div>;
}

function StatusLine({ className, children }: { className?: string; children: ReactNode }) {
  return (
    <p className={clsx('mb-0', className)} role="status">
      <Spinner as="span" animation="border" size="sm" className="me-2" aria-hidden="true" />
      {children}
    </p>
  );
}

function AutoApprovedNote() {
  return (
    <p className="small text-muted mb-0">
      <i className="bi bi-shield-check me-1" aria-hidden="true" />
      Approved automatically
    </p>
  );
}

function ReviewActions({
  disabled,
  canApprove,
  files,
  children,
  onViewChanges,
  onDecision,
  onApproveAlways,
}: {
  disabled: boolean;
  canApprove: boolean;
  files: ReviewDiffFile[] | null;
  /** Notices about the review, shown above its buttons. */
  children: ReactNode;
  onViewChanges: (() => void) | null;
  onDecision: (decision: 'approved' | 'denied') => void;
  onApproveAlways: () => void;
}) {
  const additions = files?.reduce((sum, file) => sum + file.additions, 0) ?? 0;
  const deletions = files?.reduce((sum, file) => sum + file.deletions, 0) ?? 0;
  const hiddenCount = files?.filter((file) => file.hidden).length ?? 0;
  return (
    <>
      <div className="card-body d-flex flex-wrap align-items-center column-gap-2 p-2 small">
        <i className="bi bi-file-earmark-diff text-body-secondary" aria-hidden="true" />
        {files && (
          <span className="text-nowrap">
            {files.length === 1
              ? '1 changed file'
              : `${files.length.toLocaleString()} changed files`}
          </span>
        )}
        {files?.some((file) => file.patch !== null) && <LineCounts {...{ additions, deletions }} />}
        {hiddenCount > 0 && (
          <span className="text-muted text-nowrap">{hiddenCount.toLocaleString()} not shown</span>
        )}
        <Button
          variant="link"
          size="sm"
          className="p-0 ms-auto text-nowrap text-decoration-none"
          disabled={!onViewChanges}
          onClick={onViewChanges ?? undefined}
        >
          View changes
          <i className="bi bi-chevron-right ms-1" aria-hidden="true" />
        </Button>
      </div>
      {children}
      <CardDecisionButtons
        disabled={disabled}
        canApprove={canApprove}
        onDecision={onDecision}
        onApproveAlways={onApproveAlways}
      />
    </>
  );
}

function LineCounts({ additions, deletions }: { additions: number; deletions: number }) {
  return (
    <span className="text-nowrap">
      <span className="text-success">+{additions.toLocaleString()}</span>{' '}
      <span className="text-danger">−{deletions.toLocaleString()}</span>
    </span>
  );
}

function ReviewChangesModal({
  id,
  show,
  onHide,
  files,
  error,
  actionsDisabled,
  canApprove,
  onDecision,
  onApproveAlways,
}: {
  id: string;
  show: boolean;
  onHide: () => void;
  files: ReviewDiffFile[] | null;
  error: ReactNode;
  actionsDisabled: boolean;
  canApprove: boolean;
  onDecision: (decision: 'approved' | 'denied') => void;
  onApproveAlways: () => void;
}) {
  const loadingSpinner = (
    <div className="d-flex justify-content-center p-4">
      <Spinner animation="border" size="sm" role="status">
        <span className="visually-hidden">Loading changes</span>
      </Spinner>
    </div>
  );
  return (
    <Modal
      show={show}
      size="xl"
      fullscreen="lg-down"
      aria-labelledby={`review-title-${id}`}
      scrollable
      onHide={onHide}
    >
      <Modal.Header closeButton>
        <Modal.Title id={`review-title-${id}`}>Review course changes</Modal.Title>
      </Modal.Header>
      <Modal.Body className={clsx(files && files.length > 0 && 'p-0 d-flex flex-column')}>
        {files && files.length > 0 && (
          <Suspense fallback={loadingSpinner}>
            <LazyReviewDiff files={files} />
          </Suspense>
        )}
        {files?.length === 0 && <p className="m-3">No files were changed.</p>}
        {files === null && !error && <p className="mb-0">This review is no longer pending.</p>}
        {error}
      </Modal.Body>
      <Modal.Footer>
        <DecisionButtons
          disabled={actionsDisabled}
          canApprove={canApprove}
          onDecision={onDecision}
          onApproveAlways={onApproveAlways}
        />
      </Modal.Footer>
    </Modal>
  );
}

function ReviewResult({
  result,
  entering,
}: {
  result: RequestChangesResult;
  /** Whether the result arrived while the card was open, so it eases in. */
  entering: boolean;
}) {
  const saved =
    result.decision === 'approved' &&
    (result.publication.status === 'saved_locally' || result.publication.status === 'published');
  let message = 'Changes could not be saved.';
  if (result.decision === 'denied') {
    message = 'Changes denied.';
  } else if (result.publication.status === 'conflict') {
    message = 'Course files changed since this proposal. No proposed changes were saved.';
  } else if (result.publication.status === 'unknown') {
    message =
      'Saving was interrupted before its outcome was recorded, so these changes may or may not have been saved. Check the course files or repository.';
  } else if (result.publication.status === 'saved_locally') {
    message =
      result.sync.status === 'succeeded'
        ? 'Changes saved locally and course synced.'
        : 'Changes saved locally, but the course sync failed.';
  } else if (result.publication.status === 'published') {
    message =
      result.sync.status === 'succeeded'
        ? 'Changes saved and course synced.'
        : 'Changes saved, but the course sync failed.';
  }
  return (
    <div className={clsx('w-100', entering && 'course-agent-fade')}>
      <p className="d-flex align-items-baseline gap-2 mb-0" role="status">
        {saved && result.sync.status === 'succeeded' && (
          <i className="bi bi-check-circle-fill text-success" aria-hidden="true" />
        )}
        <span>{message}</span>
      </p>
      {result.publication.status === 'conflict' && (
        <ul className="mt-2 mb-0">
          {result.publication.paths.map((path) => (
            <li key={path}>
              <code>{path}</code>
            </li>
          ))}
        </ul>
      )}
      {result.publication.status === 'failed' && (
        <ScrollableOutput
          label="Save error"
          text={result.publication.error.trim() || '(no output)'}
          className="mt-2"
        />
      )}
      {result.sync.status === 'failed' && (
        <details className="mt-2">
          <summary>Error</summary>
          <ScrollableOutput
            label="Course sync error"
            text={result.sync.error.trim() || '(no output)'}
            className="mt-2"
          />
        </details>
      )}
    </div>
  );
}

function ScrollableOutput({
  label,
  text,
  maxHeight = '16rem',
  className,
  wrap = false,
}: {
  label: string;
  text: string;
  maxHeight?: string;
  className?: string;
  wrap?: boolean;
}) {
  return (
    <pre
      className={clsx('small bg-body border rounded p-2 mb-0 overflow-auto', className)}
      style={{
        maxHeight,
        ...(wrap ? { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } : {}),
      }}
      // Scrollable regions must be reachable by keyboard.
      // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex
      tabIndex={0}
      role="region"
      aria-label={label}
    >
      {text}
    </pre>
  );
}
