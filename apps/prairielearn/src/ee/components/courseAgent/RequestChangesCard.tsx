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
      className="mt-2"
      error={failure}
      render={{ UNKNOWN: ({ message }) => message }}
    />
  );
  // An unavailable review no longer says its kind, so the chat part's kind decides.
  if ((data && 'kind' in data ? data.kind : kind) === 'data_access') {
    return (
      <>
        <DataAccessReview
          decided={data?.status === 'decided' && data.kind === 'data_access' ? data : null}
          pending={data?.status === 'pending'}
          unavailable={data?.status === 'unavailable'}
          autoApproving={autoApproving}
          disabled={decision.isPending}
          onDecision={decide}
          onApproveAlways={() => setConfirmingAlways(true)}
        />
        {autoApproveModal}
        {failureAlert}
      </>
    );
  }
  if ((data && 'kind' in data ? data.kind : kind) === 'action') {
    return (
      <>
        <ActionReview
          decided={data?.status === 'decided' && data.kind === 'action' ? data : null}
          pending={data?.status === 'pending' && data.kind === 'action' ? data : null}
          unavailable={data?.status === 'unavailable'}
          autoApproving={autoApproving}
          disabled={decision.isPending}
          onDecision={decide}
          onApproveAlways={() => setConfirmingAlways(true)}
        />
        {autoApproveModal}
        {failureAlert}
      </>
    );
  }
  const pending = data?.status === 'pending' && data.kind === 'changes' ? data : null;
  const decided = data?.status === 'decided' && data.kind === 'changes' ? data : null;
  const actionsDisabled = !pending || decision.isPending;
  const canApprove = !!pending?.diff.files;
  const approving = decision.isPending && decision.variables.decision === 'approved';
  // Approved changes are being saved, which shows in place of the choices.
  const saving = (decided && !decided.result) || approving;
  if ((pending || saving) && !sawUndecided) setSawUndecided(true);
  return (
    <div className="border rounded p-2">
      {decided?.autoApproved && (
        <p className="small text-muted mb-1">
          <i className="bi bi-shield-check me-1" aria-hidden="true" />
          Auto-approved
        </p>
      )}
      {decided?.result ? (
        <ReviewResult result={decided.result} entering={sawUndecided} />
      ) : decided?.autoApproved ? (
        <SavingStatus />
      ) : autoApproving ? (
        <p className="small text-muted mb-0" role="status">
          <Spinner animation="border" size="sm" className="me-2" aria-hidden="true" />
          Auto-approving…
        </p>
      ) : (
        <ReviewActions
          disabled={actionsDisabled}
          canApprove={canApprove}
          fileCount={pending?.diff.files?.length ?? null}
          saving={saving}
          onViewChanges={() => setShowChanges(true)}
          onDecision={decide}
          onApproveAlways={() => setConfirmingAlways(true)}
        />
      )}
      {data?.status === 'unavailable' && (
        <p className="small text-muted mt-2 mb-0">This review is no longer available.</p>
      )}
      {/* A diff can fail transiently, for example while the course is locked by another save. */}
      {(review.isError || pending?.diff.error) && (
        <Button
          className="mt-2"
          size="sm"
          variant="outline-secondary"
          onClick={() => void review.refetch()}
        >
          Reload review
        </Button>
      )}
      {pending?.diff.error && (
        <Alert variant="danger" className="mt-2 mb-0">
          {pending.diff.error}
        </Alert>
      )}
      <ReviewChangesModal
        id={reviewId}
        show={showChanges}
        loading={review.isLoading}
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
      {failureAlert}
    </div>
  );
}

/**
 * A request for access to student data: a card asking the instructor, then one line saying what
 * was decided.
 */
function DataAccessReview({
  decided,
  pending,
  unavailable,
  autoApproving,
  disabled,
  onDecision,
  onApproveAlways,
}: {
  decided: { autoApproved: boolean; result: DataAccessResult } | null;
  pending: boolean;
  unavailable: boolean;
  autoApproving: boolean;
  disabled: boolean;
  onDecision: (decision: 'approved' | 'denied') => void;
  onApproveAlways: () => void;
}) {
  if (decided) {
    if (decided.autoApproved) {
      return (
        <p className="small text-muted mb-0">
          <i className="bi bi-shield-check me-1" aria-hidden="true" />
          Auto-approved access to student data
        </p>
      );
    }
    const approved = decided.result.decision === 'approved';
    return (
      <div className="d-flex align-items-center gap-2 small text-muted">
        <i className="bi bi-table" aria-hidden="true" />
        <span>Access to student data</span>
        <span className="ms-auto" role="status">
          <i className={clsx('bi me-1', approved ? 'bi-check-lg' : 'bi-x-lg')} aria-hidden="true" />
          {approved ? 'Approved' : 'Denied'}
        </span>
      </div>
    );
  }
  if (unavailable) {
    return <p className="small text-muted mb-0">This request is no longer available.</p>;
  }
  return (
    <div className="border rounded p-2">
      {autoApproving ? (
        <p className="small text-muted mb-0" role="status">
          <Spinner animation="border" size="sm" className="me-2" aria-hidden="true" />
          Auto-approving…
        </p>
      ) : (
        <div className="d-flex flex-wrap align-items-center gap-2">
          <div className="d-flex align-items-center gap-2">
            <i className="bi bi-table text-body-secondary" aria-hidden="true" />
            <span>The agent would like to access student data</span>
          </div>
          <DecisionButtons
            disabled={disabled || !pending}
            canApprove
            onDecision={onDecision}
            onApproveAlways={onApproveAlways}
          />
        </div>
      )}
    </div>
  );
}

/**
 * A request to run an action: a card with its sentence and input asking the instructor, then one
 * line saying what happened.
 */
function ActionReview({
  decided,
  pending,
  unavailable,
  autoApproving,
  disabled,
  onDecision,
  onApproveAlways,
}: {
  decided: { autoApproved: boolean; sentence: string; result: ActionResult } | null;
  pending: { sentence: string; input: Record<string, unknown> } | null;
  unavailable: boolean;
  autoApproving: boolean;
  disabled: boolean;
  onDecision: (decision: 'approved' | 'denied') => void;
  onApproveAlways: () => void;
}) {
  if (decided) {
    const { decision, outcome } = decided.result;
    if (decided.autoApproved) {
      return (
        <p className="small text-muted text-break mb-0">
          <i className="bi bi-shield-check me-1" aria-hidden="true" />
          {outcome?.status === 'succeeded'
            ? `Auto-approved: ${outcome.summary}`
            : `Auto-approved, but it failed: ${outcome?.message}`}
        </p>
      );
    }
    const status =
      decision === 'denied'
        ? { icon: 'bi-x-lg', label: 'Denied' }
        : outcome?.status === 'failed'
          ? { icon: 'bi-exclamation-circle', label: 'Failed' }
          : { icon: 'bi-check-lg', label: 'Approved' };
    return (
      <div className="small text-muted">
        <div className="d-flex align-items-center gap-2">
          <i className="bi bi-lightning" aria-hidden="true" />
          <span className="text-break">
            {outcome?.status === 'succeeded' ? outcome.summary : decided.sentence}
          </span>
          <span className="ms-auto flex-shrink-0" role="status">
            <i className={clsx('bi me-1', status.icon)} aria-hidden="true" />
            {status.label}
          </span>
        </div>
        {outcome?.status === 'failed' && <p className="text-break mt-1 mb-0">{outcome.message}</p>}
      </div>
    );
  }
  if (unavailable) {
    return <p className="small text-muted mb-0">This request is no longer available.</p>;
  }
  return (
    <div className="border rounded p-2">
      {autoApproving ? (
        <p className="small text-muted mb-0" role="status">
          <Spinner animation="border" size="sm" className="me-2" aria-hidden="true" />
          Auto-approving…
        </p>
      ) : (
        <>
          <div className="d-flex align-items-baseline gap-2">
            <i className="bi bi-lightning text-body-secondary" aria-hidden="true" />
            <span className="text-break">
              The agent would like to {pending ? lowerFirst(pending.sentence) : 'run an action'}
            </span>
          </div>
          {pending && <ActionInputFields input={pending.input} />}
          <div className="d-flex mt-2">
            <DecisionButtons
              disabled={disabled || !pending}
              canApprove
              onDecision={onDecision}
              onApproveAlways={onApproveAlways}
            />
          </div>
        </>
      )}
    </div>
  );
}

/** The card's sentence starts with a verb, so it reads on after "The agent would like to". */
function lowerFirst(sentence: string) {
  return sentence.charAt(0).toLowerCase() + sentence.slice(1);
}

/** An action request's input as the agent sent it, one field per line. */
function ActionInputFields({ input }: { input: Record<string, unknown> }) {
  return (
    <ul className="list-unstyled small text-body-secondary mt-1 mb-0">
      {Object.entries(input).map(([name, value]) => (
        <li key={name} className="text-break">
          {name}: {formatInputValue(value)}
        </li>
      ))}
    </ul>
  );
}

function formatInputValue(value: unknown) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && value.every((item) => typeof item !== 'object')) {
    return value.join(', ');
  }
  return JSON.stringify(value);
}

function SavingStatus() {
  return (
    <div
      className="course-agent-review-progress course-agent-fade d-flex align-items-center gap-2 small"
      role="status"
    >
      <Spinner
        animation="border"
        variant="primary"
        style={{ width: '0.875rem', height: '0.875rem', borderWidth: '0.125em' }}
        aria-hidden="true"
      />
      <span>Saving and syncing…</span>
    </div>
  );
}

function ReviewActions({
  disabled,
  canApprove,
  fileCount,
  saving,
  onViewChanges,
  onDecision,
  onApproveAlways,
}: {
  disabled: boolean;
  canApprove: boolean;
  fileCount: number | null;
  /** Approved changes are being saved, which replaces the choices while it happens. */
  saving: boolean;
  onViewChanges: () => void;
  onDecision: (decision: 'approved' | 'denied') => void;
  onApproveAlways: () => void;
}) {
  return (
    <div className="d-flex flex-wrap align-items-center gap-2">
      <div className="d-flex align-items-center gap-2">
        <i className="bi bi-exclamation-triangle text-warning" aria-hidden="true" />
        <span>Review course changes</span>
      </div>
      <Button variant="link" size="sm" className="p-0 text-nowrap" onClick={onViewChanges}>
        {fileCount === null
          ? 'View changes'
          : `View ${fileCount === 1 ? '1 changed file' : `${fileCount} changed files`}`}
      </Button>
      {saving ? (
        <div className="ms-auto">
          <SavingStatus />
        </div>
      ) : (
        <DecisionButtons
          disabled={disabled}
          canApprove={canApprove}
          onDecision={onDecision}
          onApproveAlways={onApproveAlways}
        />
      )}
    </div>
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
    <div className="d-flex align-items-center gap-2 flex-shrink-0 ms-auto">
      <Button size="sm" disabled={disabled || !canApprove} onClick={() => onDecision('approved')}>
        Approve
      </Button>
      <Button
        variant="outline-primary"
        size="sm"
        disabled={disabled || !canApprove}
        onClick={onApproveAlways}
      >
        Auto-approve
      </Button>
      <Button
        variant="outline-secondary"
        size="sm"
        disabled={disabled}
        onClick={() => onDecision('denied')}
      >
        Deny
      </Button>
    </div>
  );
}

function ReviewChangesModal({
  id,
  show,
  onHide,
  loading,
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
  loading: boolean;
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
        {loading && loadingSpinner}
        {files && files.length > 0 && (
          <Suspense fallback={loadingSpinner}>
            <LazyReviewDiff files={files} />
          </Suspense>
        )}
        {files?.length === 0 && <p className="m-3">No files were changed.</p>}
        {files === null && !loading && !error && (
          <p className="mb-0">This review is no longer pending.</p>
        )}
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
          Auto-approve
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
