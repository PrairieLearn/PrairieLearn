import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import clsx from 'clsx';
import { type ReactNode, Suspense, lazy, useState } from 'react';
import { Alert, Button, Modal, Spinner } from 'react-bootstrap';

import type {
  ActionResult,
  DataAccessResult,
  RequestChangesResult,
  ReviewKind,
} from '@prairielearn/course-agent-types';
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

export function RequestChangesCard({
  conversationId,
  reviewId,
  kind,
  autoApproving,
  onAlwaysApprove,
}: {
  conversationId: string;
  reviewId: string;
  /** From the chat part, so the right card shows while the review loads. */
  kind?: ReviewKind;
  /** PrairieLearn is deciding this review under auto-approve. */
  autoApproving: boolean;
  /** The instructor approved this review and turned on auto-approve for the conversation. */
  onAlwaysApprove: () => void;
}) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const [showChanges, setShowChanges] = useState(false);
  const [confirmingAlways, setConfirmingAlways] = useState(false);
  // A result that arrives while the card is open eases in; one loaded with history is just shown.
  const [sawUndecided, setSawUndecided] = useState(false);
  const reviewInput = { conversationId, reviewId };
  const review = useQuery({
    ...trpc.courseAgent.getReview.queryOptions(reviewInput),
    retry: false,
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
    onSuccess: invalidate,
  });
  const data = review.data;
  const failure =
    getAppError<CourseAgentError['GetReview']>(review.error) ??
    getAppError<CourseAgentError['PostReviewDecision']>(decision.error);
  const decide = (value: 'approved' | 'denied') =>
    decision.mutate({ conversationId, reviewId, decision: value });
  const approveAlways = () =>
    decision.mutate(
      { conversationId, reviewId, decision: 'approved' },
      { onSuccess: onAlwaysApprove },
    );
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
  const failureAlert = failure && (
    <AppErrorAlert
      className="mb-0 w-100"
      error={failure}
      render={{ UNKNOWN: ({ message }) => message }}
    />
  );
  // An unavailable review no longer says its kind, so the chat part's kind decides.
  if ((data && 'kind' in data ? data.kind : kind) === 'data_access') {
    if (data?.status === 'pending' && !sawUndecided) setSawUndecided(true);
    return (
      <div className="card bg-body-tertiary">
        <DataAccessReview
          decided={data?.status === 'decided' && data.kind === 'data_access' ? data : null}
          entering={sawUndecided}
          autoApproving={autoApproving}
          disabled={data?.status !== 'pending' || decision.isPending}
          onDecision={decide}
          onApproveAlways={() => setConfirmingAlways(true)}
        >
          {data?.status === 'unavailable' && (
            <p className="mb-0">This review is no longer available.</p>
          )}
          {failureAlert}
        </DataAccessReview>
        {autoApproveModal}
      </div>
    );
  }
  if ((data && 'kind' in data ? data.kind : kind) === 'action') {
    if (data?.status === 'pending' && !sawUndecided) setSawUndecided(true);
    return (
      <div className="card bg-body-tertiary">
        <ActionReview
          decided={data?.status === 'decided' && data.kind === 'action' ? data : null}
          pending={data?.status === 'pending' && data.kind === 'action' ? data : null}
          entering={sawUndecided}
          autoApproving={autoApproving}
          disabled={data?.status !== 'pending' || decision.isPending}
          onDecision={decide}
          onApproveAlways={() => setConfirmingAlways(true)}
        >
          {data?.status === 'unavailable' && (
            <p className="mb-0">This review is no longer available.</p>
          )}
          {failureAlert}
        </ActionReview>
        {autoApproveModal}
      </div>
    );
  }
  const pending = data?.status === 'pending' && data.kind === 'changes' ? data : null;
  const decided = data?.status === 'decided' && data.kind === 'changes' ? data : null;
  const actionsDisabled = !pending || decision.isPending;
  const canApprove = !!pending?.diff.files;
  const approving = decision.isPending && decision.variables.decision === 'approved';
  // Approved changes are being saved, which shows in place of the choices.
  const saving = (!!decided && !decided.result) || approving;
  if ((pending || saving) && !sawUndecided) setSawUndecided(true);
  // Once decided, the review no longer has a diff or choices, so the card shows only its progress.
  const showActions = (!data || !!pending) && !autoApproving && !saving;
  const notices = (
    <>
      {data?.status === 'unavailable' && (
        <p className="mb-0">This review is no longer available.</p>
      )}
      {/* A diff can fail transiently, for example while the course is locked by another save. */}
      {(review.isError || pending?.diff.error) && (
        <Button size="sm" variant="outline-secondary" onClick={() => void review.refetch()}>
          Reload review
        </Button>
      )}
      {pending?.diff.error && (
        <Alert variant="danger" className="mb-0 w-100">
          {pending.diff.error}
        </Alert>
      )}
      {failureAlert}
    </>
  );
  const hasNotices = review.isError || !!pending?.diff.error || !!failure;
  return (
    <div className="card bg-body-tertiary">
      {showActions ? (
        <ReviewActions
          disabled={actionsDisabled}
          canApprove={canApprove}
          files={pending?.diff.files ?? null}
          // Nothing to show until the review loads; a failed load offers to reload it instead.
          onViewChanges={data ? () => setShowChanges(true) : null}
          onDecision={decide}
          onApproveAlways={() => setConfirmingAlways(true)}
        >
          {hasNotices && <CardBody>{notices}</CardBody>}
        </ReviewActions>
      ) : (
        <CardBody>
          {decided?.autoApproved && (
            <p className="small text-muted mb-0">
              <i className="bi bi-shield-check me-1" aria-hidden="true" />
              Approved automatically
            </p>
          )}
          {decided?.result ? (
            <ReviewResult result={decided.result} entering={sawUndecided} />
          ) : saving ? (
            <SavingStatus />
          ) : (
            autoApproving && (
              <p className="mb-0" role="status">
                <Spinner animation="border" size="sm" className="me-2" aria-hidden="true" />
                Approving automatically…
              </p>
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

/** The inside of a student data read's card, in the file review card's style. */
function DataAccessReview({
  decided,
  entering,
  autoApproving,
  disabled,
  children,
  onDecision,
  onApproveAlways,
}: {
  decided: { autoApproved: boolean; result: DataAccessResult } | null;
  /** Whether the decision arrived while the card was open, so it eases in. */
  entering: boolean;
  autoApproving: boolean;
  disabled: boolean;
  /** Notices about the review. */
  children: ReactNode;
  onDecision: (decision: 'approved' | 'denied') => void;
  onApproveAlways: () => void;
}) {
  if (decided || autoApproving) {
    const approved = decided?.result.decision === 'approved';
    return (
      <CardBody>
        {decided?.autoApproved && (
          <p className="small text-muted mb-0">
            <i className="bi bi-shield-check me-1" aria-hidden="true" />
            Approved automatically
          </p>
        )}
        {decided ? (
          <p
            className={clsx(
              'd-flex align-items-baseline gap-2 mb-0',
              entering && 'course-agent-fade',
            )}
            role="status"
          >
            {approved && <i className="bi bi-check-circle-fill text-success" aria-hidden="true" />}
            <span>
              {approved ? 'Access to student data approved.' : 'Access to student data denied.'}
            </span>
          </p>
        ) : (
          <p className="mb-0" role="status">
            <Spinner animation="border" size="sm" className="me-2" aria-hidden="true" />
            Approving automatically…
          </p>
        )}
        {children}
      </CardBody>
    );
  }
  return (
    <>
      <div className="card-body d-flex align-items-center column-gap-2 p-2 small">
        <i className="bi bi-shield-lock text-body-secondary" aria-hidden="true" />
        <span>The agent would like to access student data</span>
      </div>
      {children && <div className="px-2 pb-2">{children}</div>}
      <DecisionButtons
        disabled={disabled}
        canApprove
        onDecision={onDecision}
        onApproveAlways={onApproveAlways}
      />
    </>
  );
}

/** The inside of an action request's card, in the student data card's style. */
function ActionReview({
  decided,
  pending,
  entering,
  autoApproving,
  disabled,
  children,
  onDecision,
  onApproveAlways,
}: {
  decided: { autoApproved: boolean; result: ActionResult } | null;
  pending: { action: string } | null;
  /** Whether the decision arrived while the card was open, so it eases in. */
  entering: boolean;
  autoApproving: boolean;
  disabled: boolean;
  /** Notices about the review. */
  children: ReactNode;
  onDecision: (decision: 'approved' | 'denied') => void;
  onApproveAlways: () => void;
}) {
  if (decided || autoApproving) {
    const result = decided?.result;
    const name = <code>{result?.action}</code>;
    return (
      <CardBody>
        {decided?.autoApproved && (
          <p className="small text-muted mb-0">
            <i className="bi bi-shield-check me-1" aria-hidden="true" />
            Approved automatically
          </p>
        )}
        {result ? (
          // The agent is told why a run failed; the card only says that it did.
          <p
            className={clsx(
              'd-flex align-items-baseline gap-2 mb-0',
              entering && 'course-agent-fade',
            )}
            role="status"
          >
            {result.outcome?.status === 'succeeded' && (
              <i className="bi bi-check-circle-fill text-success" aria-hidden="true" />
            )}
            {result.outcome?.status === 'failed' && (
              <i className="bi bi-x-circle-fill text-danger" aria-hidden="true" />
            )}
            <span className="text-break">
              {result.decision === 'denied' ? (
                <>Denied action {name}</>
              ) : result.outcome?.status === 'succeeded' ? (
                <>Completed action {name}</>
              ) : (
                <>Failed to complete action {name}</>
              )}
            </span>
          </p>
        ) : (
          <p className="mb-0" role="status">
            <Spinner animation="border" size="sm" className="me-2" aria-hidden="true" />
            Approving automatically…
          </p>
        )}
        {children}
      </CardBody>
    );
  }
  return (
    <>
      <div className="card-body d-flex align-items-baseline column-gap-2 p-2 small">
        <i className="bi bi-exclamation-triangle text-warning" aria-hidden="true" />
        <span className="text-break">
          The agent would like to perform{' '}
          {pending ? (
            <>
              action <code>{pending.action}</code>
            </>
          ) : (
            'an action'
          )}
        </span>
      </div>
      {children && <div className="px-2 pb-2">{children}</div>}
      <DecisionButtons
        disabled={disabled}
        canApprove
        onDecision={onDecision}
        onApproveAlways={onApproveAlways}
      />
    </>
  );
}

function CardBody({ children }: { children: ReactNode }) {
  return <div className="card-body d-flex flex-column align-items-start gap-2 p-2">{children}</div>;
}

function SavingStatus() {
  return (
    <p className="course-agent-fade mb-0" role="status">
      <Spinner animation="border" size="sm" className="me-2" aria-hidden="true" />
      Saving and syncing…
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
      <DecisionButtons
        disabled={disabled}
        canApprove={canApprove}
        onDecision={onDecision}
        onApproveAlways={onApproveAlways}
      />
    </>
  );
}

function DecisionButtons({
  disabled,
  canApprove,
  onDecision,
  onApproveAlways,
}: {
  disabled: boolean;
  canApprove: boolean;
  onDecision: (decision: 'approved' | 'denied') => void;
  onApproveAlways: () => void;
}) {
  return (
    <div className="d-flex flex-wrap justify-content-end gap-2 px-2 pb-2">
      <Button
        variant="outline-danger"
        size="sm"
        disabled={disabled}
        onClick={() => onDecision('denied')}
      >
        Deny
      </Button>
      <Button
        variant="outline-primary"
        size="sm"
        disabled={disabled || !canApprove}
        onClick={onApproveAlways}
      >
        Always approve
      </Button>
      <Button size="sm" disabled={disabled || !canApprove} onClick={() => onDecision('approved')}>
        Approve
      </Button>
    </div>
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
        <Button
          variant="outline-danger"
          disabled={actionsDisabled}
          onClick={() => onDecision('denied')}
        >
          Deny
        </Button>
        <Button
          variant="outline-primary"
          disabled={actionsDisabled || !canApprove}
          onClick={onApproveAlways}
        >
          Always approve
        </Button>
        <Button disabled={actionsDisabled || !canApprove} onClick={() => onDecision('approved')}>
          Approve
        </Button>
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
    <div className={clsx(entering && 'course-agent-fade')} role="status">
      <p className="d-flex align-items-baseline gap-2 mb-0">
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
        <pre className="small text-wrap mt-2 mb-0">{result.publication.error}</pre>
      )}
      {result.sync.status === 'failed' && (
        <details className="mt-2">
          <summary>Error</summary>
          <pre className="small text-wrap mt-2 mb-0">{result.sync.error}</pre>
        </details>
      )}
    </div>
  );
}
