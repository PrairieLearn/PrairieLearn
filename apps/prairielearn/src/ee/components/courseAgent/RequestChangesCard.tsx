import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import clsx from 'clsx';
import { Fragment, type ReactNode, Suspense, lazy, useState } from 'react';
import { Alert, Button, Modal, Spinner } from 'react-bootstrap';

import type { RequestChangesResult, ReviewKind } from '@prairielearn/course-agent-types';
import { run } from '@prairielearn/run';
import { getAppError } from '@prairielearn/trpc/client';
import { AppErrorAlert } from '@prairielearn/trpc/react';

import { useTRPC } from '../../../trpc/course/context.js';
import type { CourseAgentError } from '../../../trpc/course/course-agent.js';
import type { ReviewDiffFile } from '../../lib/course-agent/review-diff.js';

import { AutoApproveModal } from './AutoApproveModal.js';
import { AutoApproved } from './ToolCalls.js';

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
  canResume,
  onApprovedOnce,
  onAlwaysApprove,
}: {
  conversationId: string;
  reviewId: string;
  /** From the chat part, when there is one, so the right card shows while the review loads. */
  kind?: ReviewKind;
  /** The agent is idle but has not received this review's result, for example after Stop. */
  canResume: boolean;
  /** The instructor approved this review alone, which is when auto-approve is worth offering. */
  onApprovedOnce: () => void;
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
  const resume = useMutation({
    ...trpc.courseAgent.resume.mutationOptions(),
    retry: false,
    onSuccess: invalidate,
  });
  const data = review.data;
  const failure =
    getAppError<CourseAgentError['GetReview']>(review.error) ??
    getAppError<CourseAgentError['PostReviewDecision']>(decision.error) ??
    getAppError<CourseAgentError['Resume']>(resume.error);
  const pending = data?.status === 'pending' && data.kind === 'changes' ? data : null;
  // A decided review no longer returns its diff, so keep the last one for the card to show while
  // the changes are saved.
  const [lastFiles, setLastFiles] = useState<ReviewDiffFile[] | null>(null);
  if (pending?.diff.files && pending.diff.files !== lastFiles) setLastFiles(pending.diff.files);
  const files = pending?.diff.files ?? lastFiles;
  // The agent can continue and hide this card before the decision's request answers.
  const decide = (value: 'approved' | 'denied') => {
    void decision.mutateAsync({ conversationId, reviewId, decision: value }).then(
      () => {
        if (value === 'approved') onApprovedOnce();
      },
      () => {},
    );
  };
  const approveAlways = () =>
    void decision
      .mutateAsync({ conversationId, reviewId, decision: 'approved' })
      .then(onAlwaysApprove, () => {});
  const actionsDisabled = !pending || decision.isPending;
  const canApprove = !!pending?.diff.files;
  // The composer delivers a denial by message again when the instructor resends it.
  const resumeNotice = canResume &&
    data?.status === 'decided' &&
    data.result &&
    !data.result.viaMessage && (
      <div className="d-flex align-items-center gap-2 mt-2">
        <span className="small text-muted">The course agent has not received this result.</span>
        <Button
          variant="outline-secondary"
          size="sm"
          disabled={resume.isPending}
          onClick={() => resume.mutate({ conversationId })}
        >
          Resume
        </Button>
      </div>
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
  if (!data && kind && kind !== 'changes') {
    return (
      <div className="course-agent-review border rounded-3">
        <div className="d-flex align-items-center gap-2 text-body-secondary">
          <i
            className={clsx('bi', kind === 'action' ? 'bi-lightning' : 'bi-table')}
            aria-hidden="true"
          />
          <span role="status">Loading request…</span>
        </div>
        {failureAlert}
      </div>
    );
  }
  if (data?.status === 'decided' && data.kind === 'data_access') {
    const approved = data.result.decision === 'approved';
    return (
      <div>
        <div className="d-flex align-items-center gap-2 small text-body-secondary">
          {/* Takes a tool row's chevron space, so the icons line up. */}
          <i className="bi bi-chevron-right small flex-shrink-0 invisible" aria-hidden="true" />
          <i className="bi bi-table" aria-hidden="true" />
          <span className="text-break">Access to {formatDatasets(data.datasets)}</span>
          <DecisionStatus status={approved ? 'approved' : 'denied'} />
        </div>
        {resumeNotice}
        {failureAlert}
      </div>
    );
  }
  if (data?.status === 'pending' && data.kind === 'data_access') {
    return (
      <div className="course-agent-review border rounded-3">
        <div className="d-flex align-items-baseline gap-2">
          <i className="bi bi-table text-body-secondary" aria-hidden="true" />
          <span className="text-break">
            The agent would like to access <DatasetNames datasets={data.datasets} />
          </span>
        </div>
        <div className="mt-2">
          <DecisionButtons
            disabled={decision.isPending}
            canApprove
            onDecision={decide}
            onApproveAlways={() => setConfirmingAlways(true)}
          />
        </div>
        {autoApproveModal}
        {failureAlert}
      </div>
    );
  }
  if (data?.status === 'decided' && data.kind === 'action') {
    const { decision: decided, outcome } = data.result;
    return (
      <div>
        <div className="d-flex align-items-center gap-2 small text-body-secondary">
          {/* Takes a tool row's chevron space, so the icons line up. */}
          <i className="bi bi-chevron-right small flex-shrink-0 invisible" aria-hidden="true" />
          <i className="bi bi-lightning" aria-hidden="true" />
          <span className="text-break">
            {outcome?.status === 'succeeded' ? outcome.summary : data.sentence}
          </span>
          <DecisionStatus
            status={
              decided === 'denied' ? 'denied' : outcome?.status === 'failed' ? 'failed' : 'approved'
            }
          />
        </div>
        {outcome?.status === 'failed' && (
          <p className="small text-body-secondary mt-1 mb-0">{outcome.message}</p>
        )}
        {resumeNotice}
        {failureAlert}
      </div>
    );
  }
  if (data?.status === 'pending' && data.kind === 'action') {
    return (
      <div className="course-agent-review border rounded-3">
        <div className="d-flex align-items-baseline gap-2">
          <i className="bi bi-lightning text-body-secondary" aria-hidden="true" />
          <span className="text-break">
            The agent would like to: <strong>{data.sentence}</strong>
          </span>
        </div>
        <ActionInputFields input={data.input} />
        <div className="mt-2">
          <DecisionButtons
            disabled={decision.isPending}
            canApprove
            onDecision={decide}
            onApproveAlways={() => setConfirmingAlways(true)}
          />
        </div>
        {autoApproveModal}
        {failureAlert}
      </div>
    );
  }
  return (
    <div className="course-agent-review border rounded-3">
      {data?.status === 'decided' && data.result ? (
        <ReviewResult result={data.result} />
      ) : (
        <ReviewActions
          disabled={actionsDisabled}
          canApprove={canApprove}
          files={files}
          onViewChanges={() => setShowChanges(true)}
          onDecision={decide}
          onApproveAlways={() => setConfirmingAlways(true)}
        />
      )}
      {data?.status === 'decided' && !data.result && (
        <p className="small text-muted mt-2 mb-0" role="status">
          Saving and syncing…
        </p>
      )}
      {data?.status === 'unavailable' && (
        <p className="small text-muted mt-2 mb-0">{UNAVAILABLE}</p>
      )}
      {resumeNotice}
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
        files={files}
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
    <div className="d-flex flex-wrap gap-2">
      <Button
        size="sm"
        className="course-agent-composer-button course-agent-composer-send"
        disabled={disabled || !canApprove}
        onClick={() => onDecision('approved')}
      >
        Approve once
      </Button>
      <Button
        variant="link"
        size="sm"
        className="course-agent-composer-button course-agent-review-always"
        disabled={disabled || !canApprove}
        onClick={onApproveAlways}
      >
        Auto-approve
      </Button>
      <Button
        variant="link"
        size="sm"
        className="course-agent-composer-button"
        disabled={disabled}
        onClick={() => onDecision('denied')}
      >
        Deny
      </Button>
    </div>
  );
}

function ReviewActions({
  disabled,
  canApprove,
  files,
  onViewChanges,
  onDecision,
  onApproveAlways,
}: {
  disabled: boolean;
  canApprove: boolean;
  files: ReviewDiffFile[] | null;
  onViewChanges: () => void;
  onDecision: (decision: 'approved' | 'denied') => void;
  onApproveAlways: () => void;
}) {
  const additions = files?.reduce((sum, file) => sum + file.additions, 0) ?? 0;
  const deletions = files?.reduce((sum, file) => sum + file.deletions, 0) ?? 0;
  return (
    <>
      <div className="d-flex align-items-center gap-2">
        <i className="bi bi-exclamation-triangle text-warning" aria-hidden="true" />
        <span>Review course changes</span>
      </div>
      <Button
        variant="link"
        className="course-agent-review-files"
        title="View changes"
        onClick={onViewChanges}
      >
        <i className="bi bi-file-earmark-diff text-body-secondary" aria-hidden="true" />
        {files && (
          <span className="text-truncate">
            {files.length === 1 ? '1 changed file' : `${files.length} changed files`}
          </span>
        )}
        {files?.some((file) => file.patch !== null) && (
          <span className="flex-shrink-0">
            <span className="text-success">+{additions}</span>{' '}
            <span className="text-danger">−{deletions}</span>
          </span>
        )}
        <span className="course-agent-review-view d-flex align-items-center gap-1 ms-auto flex-shrink-0">
          <span>
            View<span className="course-agent-review-view-wide"> changes</span>
          </span>
          <i className="bi bi-chevron-right" aria-hidden="true" />
        </span>
      </Button>
      <DecisionButtons
        disabled={disabled}
        canApprove={canApprove}
        onDecision={onDecision}
        onApproveAlways={onApproveAlways}
      />
    </>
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
        <Button disabled={actionsDisabled || !canApprove} onClick={() => onDecision('approved')}>
          Approve once
        </Button>
        <Button
          variant="outline-primary"
          disabled={actionsDisabled || !canApprove}
          onClick={onApproveAlways}
        >
          Auto-approve
        </Button>
        <Button
          variant="outline-secondary"
          disabled={actionsDisabled}
          onClick={() => onDecision('denied')}
        >
          Deny
        </Button>
      </Modal.Footer>
    </Modal>
  );
}

function ReviewResult({ result }: { result: RequestChangesResult }) {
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
    <div role="status">
      <p className="mb-0">{message}</p>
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

const UNAVAILABLE = 'This review is no longer available.';

/** A chat part for a review that can no longer be read, such as one saved before reviews had kinds. */
export function UnavailableReview() {
  return (
    <div className="course-agent-review border rounded-3">
      <p className="small text-muted mb-0">{UNAVAILABLE}</p>
    </div>
  );
}

/** A data access request PrairieLearn approved for the instructor; it names the datasets. */
export function AutoApprovedAccess({
  conversationId,
  reviewId,
}: {
  conversationId: string;
  reviewId: string;
}) {
  const trpc = useTRPC();
  const review = useQuery({
    ...trpc.courseAgent.getReview.queryOptions({ conversationId, reviewId }),
    retry: false,
  });
  const datasets =
    review.data?.status === 'decided' && review.data.kind === 'data_access'
      ? review.data.datasets
      : null;
  return (
    <AutoApproved
      label={
        datasets ? `Auto-approved access to ${formatDatasets(datasets)}` : 'Auto-approved access'
      }
    />
  );
}

/** A dataset's name as the instructor reads it, such as "Course instances". */
function datasetLabel(name: string) {
  const words = name.replaceAll('_', ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function datasetParts(datasets: string[]) {
  return new Intl.ListFormat('en', { type: 'conjunction' }).formatToParts(
    datasets.map(datasetLabel),
  );
}

/** Dataset names joined as a sentence would, such as "Questions, Assessments, and Submissions". */
function formatDatasets(datasets: string[]) {
  return datasetParts(datasets)
    .map((part) => part.value)
    .join('');
}

function DatasetNames({ datasets }: { datasets: string[] }) {
  return datasetParts(datasets).map((part, index) => (
    // The parts are fixed for a given list, so their positions are stable keys.
    // oxlint-disable-next-line react/no-array-index-key
    <Fragment key={index}>
      {part.type === 'element' ? <strong>{part.value}</strong> : part.value}
    </Fragment>
  ));
}

const DECISION_STATUS = {
  approved: { icon: 'bi-check-lg', label: 'Approved' },
  denied: { icon: 'bi-x-lg', label: 'Denied' },
  failed: { icon: 'bi-exclamation-circle', label: 'Failed' },
};

function DecisionStatus({ status }: { status: keyof typeof DECISION_STATUS }) {
  const { icon, label } = DECISION_STATUS[status];
  return (
    <span className="small text-body-secondary ms-auto flex-shrink-0" role="status">
      <i className={clsx('bi me-1', icon)} aria-hidden="true" />
      {label}
    </span>
  );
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

/** An action PrairieLearn ran for the instructor; it says what happened. */
export function AutoApprovedAction({
  conversationId,
  reviewId,
}: {
  conversationId: string;
  reviewId: string;
}) {
  const trpc = useTRPC();
  const review = useQuery({
    ...trpc.courseAgent.getReview.queryOptions({ conversationId, reviewId }),
    retry: false,
  });
  const outcome =
    review.data?.status === 'decided' && review.data.kind === 'action'
      ? review.data.result.outcome
      : undefined;
  // Unlike a tool row, the line wraps, so a long summary or failure reason is shown in full.
  return (
    <div className="d-flex align-items-center gap-2 small text-body-secondary">
      {/* Takes a tool row's chevron space, so the icons line up. */}
      <i className="bi bi-chevron-right small flex-shrink-0 invisible" aria-hidden="true" />
      <i className="bi bi-shield-check flex-shrink-0" aria-hidden="true" />
      <span className="text-break">
        {run(() => {
          if (outcome?.status === 'succeeded') return `Auto-approved: ${outcome.summary}`;
          if (outcome?.status === 'failed') {
            return `Auto-approved, but it failed: ${outcome.message}`;
          }
          return 'Auto-approved action';
        })}
      </span>
    </div>
  );
}
