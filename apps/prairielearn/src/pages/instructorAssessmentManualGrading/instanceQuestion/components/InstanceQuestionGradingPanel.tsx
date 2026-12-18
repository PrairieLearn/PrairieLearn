import { QueryClient, useMutation } from '@tanstack/react-query';
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import Alert from 'react-bootstrap/Alert';
import Form from 'react-bootstrap/Form';

import { QueryClientProviderDebug } from '@prairielearn/trpc/react';
import { NuqsAdapter } from '@prairielearn/ui';

import { subscribeToInstanceQuestionGradingPanelUpdates } from '../../../../lib/client/manual-grading-events.js';
import { mathjaxTypeset } from '../../../../lib/client/mathjax.js';
import { createAssessmentQuestionTrpcClient } from '../../../../trpc/assessmentQuestion/client.js';
import type { FileAnnotationGradeReview } from '../instanceQuestion.shared.js';
import { type DraftStatus, GradingDraftQueue } from '../utils/gradingDraftQueue.js';
import {
  createFormState,
  draftFromForm,
  percentageValue,
  pointsValue,
  referencedRubricItemIds,
  roundPoints,
  syncRubricScore,
} from '../utils/gradingPanelState.js';

import { GradingDraftStatus } from './GradingDraftStatus.js';
import { GradingPoints, TotalPoints } from './GradingPoints.js';
import { InstanceQuestionGradingActions } from './InstanceQuestionGradingActions.js';
import {
  InstanceQuestionGradingConflictModal,
  type InstanceQuestionGradingConflictModalProps,
} from './InstanceQuestionGradingConflictModal.js';
import type {
  GradingFormState,
  InstanceQuestionGradingPanelProps,
} from './InstanceQuestionGradingPanel.types.js';
import { InstanceQuestionGroupSelector } from './InstanceQuestionGroupSelector.js';
import { RubricInput } from './RubricInput.js';
import type { SubmissionFileEditorProps } from './annotations/types.js';
import { useSubmissionFileEditor } from './annotations/useSubmissionFileEditor.js';

const SCORE_DISPLAY_CHANGE_EVENT = 'manual-grading-score-display-change';

function subscribeToScoreDisplay(callback: () => void): () => void {
  document.addEventListener(SCORE_DISPLAY_CHANGE_EVENT, callback);
  return () => document.removeEventListener(SCORE_DISPLAY_CHANGE_EVENT, callback);
}

function getScoreDisplaySnapshot(): boolean {
  return window.localStorage.manual_grading_score_use === 'percentage';
}

function isEditableShortcutTarget(target: HTMLElement): boolean {
  if (target.isContentEditable || ['SELECT', 'TEXTAREA'].includes(target.tagName)) return true;
  return (
    target instanceof HTMLInputElement &&
    !['button', 'checkbox', 'radio', 'submit'].includes(target.type)
  );
}

interface GradingPageProps {
  data: InstanceQuestionGradingPanelProps;
  draftClient?: Parameters<typeof createAssessmentQuestionTrpcClient>[0];
  files?: SubmissionFileEditorProps;
  conflict?: InstanceQuestionGradingConflictModalProps;
}

function InstanceQuestionGradingPanelInner({
  data: initialData,
  client,
  editor,
}: {
  data: InstanceQuestionGradingPanelProps;
  client?: ReturnType<typeof createAssessmentQuestionTrpcClient>;
  editor?: ReturnType<typeof useSubmissionFileEditor>;
}) {
  const [data, setData] = useState(initialData);
  const [formState, setFormState] = useState(() => createFormState(initialData));
  const [status, setStatus] = useState<DraftStatus>({
    changed: !!initialData.draft?.grade,
    stale: !!initialData.draft?.stale,
    saving: false,
  });
  const createQueue = useCallback(
    (panel: InstanceQuestionGradingPanelProps, state: GradingFormState) => {
      if (!client || !panel.draft) return;
      const submissionId = panel.submission.id;
      return new GradingDraftQueue(
        panel.draft,
        draftFromForm(state),
        (draft) => client.manualGradingDrafts.save.mutate({ submissionId, draft }),
        setStatus,
      );
    },
    [client],
  );
  const [queue, setQueue] = useState(() => createQueue(initialData, formState));
  const currentQueue = useEffectEvent(() => queue);
  // Warn when navigating away with a pending grade or file save.
  useLayoutEffect(() => {
    if (!queue) return;
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (queue.unsaved) event.preventDefault();
    };
    window.addEventListener('beforeunload', beforeUnload);
    return () => {
      window.removeEventListener('beforeunload', beforeUnload);
      queue.dispose();
    };
  }, [queue]);

  function editGrade(update: (current: GradingFormState) => GradingFormState, immediate = false) {
    const next = syncRubricScore(data, update(formState));
    setFormState(next);
    queue?.edit(draftFromForm(next), immediate);
  }

  const preferPercentage = useSyncExternalStore(
    subscribeToScoreDisplay,
    getScoreDisplaySnapshot,
    () => false,
  );
  const adjustmentInputRef = useRef<HTMLInputElement>(null);
  const feedbackRef = useRef<HTMLTextAreaElement>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const gradeButtonRef = useRef<HTMLButtonElement>(null);
  const nextButtonRef = useRef<HTMLButtonElement>(null);

  // The main and conflicting grades have different scores, but share the files being reviewed.
  const fileReview = editor?.fileReview;
  const [submissionChanged, setSubmissionChanged] = useState(false);
  if (editor && formState.fileAnnotations !== editor.summaries) {
    setFormState(syncRubricScore(data, { ...formState, fileAnnotations: editor.summaries }));
  }
  const removeLinkedComments = useMutation({
    mutationFn: async (rubricItemId: string) => {
      if (!editor || editor.submissionId !== data.submission.id) {
        throw new Error('Reload the grading page to review the linked comments.');
      }
      return editor.confirmAndRemoveRubricItem(rubricItemId, queue);
    },
    onSuccess: (fileAnnotations, id) => {
      if (!fileAnnotations) return;
      setFormState((current) => {
        const selectedRubricItemIds = new Set(current.selectedRubricItemIds);
        selectedRubricItemIds.delete(id);
        return syncRubricScore(data, { ...current, fileAnnotations, selectedRubricItemIds });
      });
    },
  });
  async function saveDrafts() {
    await editor?.save();
    await queue?.flush();
  }
  const gradeMutation = useMutation({
    mutationFn: async (body: URLSearchParams) => {
      await saveDrafts();
      if (queue) body.set('draft_version', JSON.stringify(queue.currentVersion));
      if (editor) body.set('file_annotations', JSON.stringify(editor.snapshot()));
      const res = await fetch(window.location.href, {
        method: 'POST',
        headers: { Accept: 'application/json' },
        body,
      });
      if (res.redirected) {
        window.location.assign(res.url);
        return;
      }
      const result:
        | { review: FileAnnotationGradeReview }
        | { redirectUrl: string }
        | { error: string }
        | { message: string } = await res.json();
      if (res.status === 409 && 'review' in result) {
        if (!editor) throw new Error('Reload the grading page to review the changed files.');
        editor.review(result.review);
      } else if (res.ok && 'redirectUrl' in result) {
        window.location.assign(result.redirectUrl);
      } else {
        throw new Error(
          'message' in result
            ? result.message
            : 'error' in result
              ? result.error
              : 'Could not submit this grade.',
        );
      }
    },
  });
  const discard = useMutation({
    mutationFn: async () => {
      if (!client || !queue) return;
      await editor?.save();
      await queue.discard((expected) =>
        client.manualGradingDrafts.discard.mutate({
          submissionId: data.submission.id,
          expected,
        }),
      );
      window.location.reload();
    },
  });
  const navigation = useMutation({
    mutationFn: async (submitter: HTMLButtonElement) => {
      await saveDrafts();
      const form = formRef.current!;
      const action = document.createElement('input');
      action.type = 'hidden';
      action.name = submitter.name;
      action.value = submitter.value;
      form.append(action);
      form.submit();
      action.remove();
    },
  });
  const busy =
    discard.isPending ||
    navigation.isPending ||
    gradeMutation.isPending ||
    removeLinkedComments.isPending;
  // The grade and linked-comment removal both depend on a consistent set of saved drafts.
  useEffect(() => {
    if (!busy) return;
    const pane = document.querySelector<HTMLElement>('.instance-question-manual-grading-question');
    if (!pane) return;
    pane.inert = true;
    return () => {
      pane.inert = false;
    };
  }, [busy]);

  const gradeDisabled =
    busy ||
    status.stale ||
    Boolean(data.draft?.published && !status.changed) ||
    submissionChanged ||
    Boolean(
      fileReview && (!editor.filesReviewed || fileReview.submissionId !== data.submission.id),
    );

  // Navigation saves the draft without submitting the grade.
  function submitGrade(event: React.SubmitEvent<HTMLFormElement>) {
    if (busy) {
      event.preventDefault();
      return;
    }
    const submitter = event.nativeEvent.submitter;
    if (!(submitter instanceof HTMLButtonElement)) return;
    if (submitter.value !== 'add_manual_grade') {
      if (queue) {
        event.preventDefault();
        navigation.mutate(submitter);
      }
      return;
    }
    if (!queue && !editor) return;
    const formData = new FormData(event.currentTarget, submitter);
    event.preventDefault();
    if (gradeDisabled) return;
    const body = new URLSearchParams();
    formData.forEach((value, key) => body.append(key, value.toString()));
    gradeMutation.mutate(body);
  }

  const maxPoints = data.assessmentQuestion.maxPoints;
  const usePercentage = maxPoints > 0 && preferPercentage;
  const maxRubricPoints = data.rubricData?.replaceAutoPoints
    ? maxPoints
    : data.assessmentQuestion.maxManualPoints || maxPoints;
  const showAutoPoints =
    data.assessmentQuestion.maxAutoPoints !== 0 ||
    Number(formState.autoPoints) !== 0 ||
    formState.autoEditing;
  const showRubricWithTotal = Boolean(data.rubricData?.replaceAutoPoints && showAutoPoints);
  const totalPoints = roundPoints(
    Number(formState.autoPoints || 0) + Number(formState.manualPoints || 0),
  );
  const editShortcuts = data.context === 'main' && data.enableSingleKeyShortcuts && !data.disabled;
  const showNextShortcut =
    data.context === 'main' && data.enableSingleKeyShortcuts && data.skipText === 'Next';
  const aiSelectedRubricItemIds = data.aiGradingInfo?.submissionManuallyGraded
    ? new Set(data.aiGradingInfo.selectedRubricItemIds)
    : null;

  const adjustFeedbackHeight = useCallback(() => {
    const element = feedbackRef.current;
    if (!element) return;
    element.style.height = '';
    if (element.scrollHeight) {
      const style = window.getComputedStyle(element);
      element.style.height = `${
        element.scrollHeight +
        Number.parseFloat(style.borderTopWidth) +
        Number.parseFloat(style.borderBottomWidth)
      }px`;
    }
  }, []);

  const refreshAnnotations = editor?.refresh;
  useEffect(() => {
    // AI grading and rubric editing live in separate React islands. This event replaces the panel
    // data without coupling those islands to this component's internal form state.
    if (data.context !== 'main') return;
    return subscribeToInstanceQuestionGradingPanelUpdates<InstanceQuestionGradingPanelProps>(
      ({ gradingPanelProps, preserveValues }) => {
        const activeQueue = currentQueue();
        if (
          (activeQueue || refreshAnnotations) &&
          gradingPanelProps.submission.id !== data.submission.id
        ) {
          setSubmissionChanged(true);
          return;
        }
        if (activeQueue) {
          if (activeQueue.unsaved) {
            setStatus((current) => ({
              ...current,
              error: new Error('The grading page changed. Reload before continuing.'),
            }));
            return;
          }
          setQueue(createQueue(gradingPanelProps, createFormState(gradingPanelProps)));
          setStatus({
            changed: !!gradingPanelProps.draft?.grade,
            stale: !!gradingPanelProps.draft?.stale,
            saving: false,
          });
        }
        refreshAnnotations?.(gradingPanelProps.submission.annotationVersions);
        // Keep the refreshed modifiedAt even when preserving unsaved values. Saving rubric
        // settings can recompute the instance question, so restoring the old timestamp would make
        // the next grade conflict with the grader's own rubric update.
        setData((current) => ({
          ...gradingPanelProps,
          context: current.context,
          csrfToken: current.csrfToken,
        }));
        setFormState((current) =>
          createFormState(
            gradingPanelProps,
            preserveValues && gradingPanelProps.submission.id === data.submission.id
              ? current
              : undefined,
          ),
        );
      },
    );
  }, [data.context, data.submission.id, createQueue, refreshAnnotations]);

  useEffect(() => {
    // Rubric descriptions and grader guidelines can contain math, including after an island update.
    if (formRef.current) void mathjaxTypeset([formRef.current]);
  }, [data]);

  useEffect(() => {
    // Textareas do not grow with their content, so remeasure after the feedback changes.
    adjustFeedbackHeight();
  }, [adjustFeedbackHeight, formState.feedback]);

  useEffect(() => {
    // Single-key shortcuts are scoped to the main panel so hidden conflict panels cannot react to
    // the same keystroke. Text-entry controls and modified key combinations retain native behavior.
    if (busy || data.context !== 'main' || !data.enableSingleKeyShortcuts) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.repeat ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        !(event.target instanceof HTMLElement) ||
        isEditableShortcutTarget(event.target) ||
        (document.querySelector('.submission-file-annotation-editor') &&
          !formRef.current?.contains(event.target)) ||
        document.querySelector('.modal.show')
      ) {
        return;
      }

      const key = event.key.toLowerCase();
      if (key === 'n' && showNextShortcut) {
        nextButtonRef.current?.click();
        return;
      }
      if (!editShortcuts) return;
      if (key === 'f') {
        event.preventDefault();
        feedbackRef.current?.focus();
        return;
      }
      if (key === 'g') {
        gradeButtonRef.current?.click();
        return;
      }
      if (key === 'a') {
        if (data.rubricData && !formState.showAdjustment) {
          setFormState((current) => ({ ...current, showAdjustment: true }));
          requestAnimationFrame(() => adjustmentInputRef.current?.focus());
        }
        return;
      }

      formRef.current
        ?.querySelector<HTMLInputElement>(
          `input.js-selectable-rubric-item:enabled[data-key-binding="${CSS.escape(key)}" i]`,
        )
        ?.click();
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [busy, data, editShortcuts, formState.showAdjustment, showNextShortcut]);

  function changeRubricItem(id: string, selected: boolean) {
    if (!selected && referencedRubricItemIds(formState).has(id)) {
      removeLinkedComments.mutate(id);
      return;
    }
    editGrade((current) => {
      const selectedRubricItemIds = new Set(current.selectedRubricItemIds);
      if (selected) selectedRubricItemIds.add(id);
      else selectedRubricItemIds.delete(id);
      return { ...current, selectedRubricItemIds };
    }, true);
  }

  const annotationEditor =
    data.context === 'main' && !data.disabled && editor?.submissionId === data.submission.id
      ? editor
      : undefined;
  const rubricInput = data.rubricData ? (
    <RubricInput
      adjustmentInputRef={adjustmentInputRef}
      adjustmentPercentage={formState.adjustmentPercentage}
      adjustmentPoints={formState.adjustmentPoints}
      aiSelectedRubricItemIds={aiSelectedRubricItemIds}
      context={data.context}
      disabled={data.disabled}
      enableKeyboardShortcuts={editShortcuts}
      maxPoints={maxPoints}
      maxRubricPoints={maxRubricPoints}
      rubricData={data.rubricData}
      annotations={
        annotationEditor && {
          draggableItems: annotationEditor.active ? data.rubricData.annotationItems : undefined,
          linkedItemIds: referencedRubricItemIds(formState),
          jumpToComment: (id) => annotationEditor.jumpToComment(id, formState.fileAnnotations),
        }
      }
      selectedRubricItemIds={formState.selectedRubricItemIds}
      showAdjustment={formState.showAdjustment}
      showEditRubricButton={data.context === 'main'}
      usePercentage={usePercentage}
      onRubricItemChange={changeRubricItem}
      onShowAdjustment={() => {
        setFormState((current) => ({ ...current, showAdjustment: true }));
        requestAnimationFrame(() => adjustmentInputRef.current?.focus());
      }}
      onAdjustmentPointsChange={(value) =>
        editGrade((current) => ({
          ...current,
          adjustmentPercentage: value ? percentageValue(Number(value), maxRubricPoints) : '',
          adjustmentPoints: value,
        }))
      }
      onAdjustmentPercentageChange={(value) =>
        editGrade((current) => ({
          ...current,
          adjustmentPercentage: value,
          adjustmentPoints: value ? pointsValue((Number(value) * maxRubricPoints) / 100) : '',
        }))
      }
    />
  ) : null;

  const form = (
    <form
      ref={formRef}
      id={`manual-grading-${data.context}`}
      name="manual-grading-form"
      method="POST"
      aria-busy={busy}
      inert={busy}
      onSubmit={submitGrade}
    >
      <input type="hidden" name="__csrf_token" value={data.csrfToken} />
      <input type="hidden" name="modified_at" value={data.instanceQuestion.modifiedAt} />
      <input type="hidden" name="submission_id" value={data.submission.id} />
      {/* Before hydration, native form posts must still check the original file revisions. */}
      {!editor && !queue && !!initialData.submission.annotationVersions?.length && (
        <input
          type="hidden"
          name="file_annotations"
          value={JSON.stringify({
            submissionId: initialData.submission.id,
            versions: initialData.submission.annotationVersions,
          })}
        />
      )}

      <ul className="list-group list-group-flush">
        {submissionChanged && (
          <li className="list-group-item">
            <Alert variant="warning" className="mb-0">
              A newer submission is available. Finish your edits, then reload the page before
              grading.
            </Alert>
          </li>
        )}
        {navigation.isError && (
          <li className="list-group-item">
            <Alert variant="danger">{navigation.error.message}</Alert>
          </li>
        )}
        {maxPoints > 0 && (
          <li className="list-group-item d-flex justify-content-center">
            <span>Points</span>
            <Form.Check
              className="form-switch mx-2"
              type="switch"
              name="use_score_perc"
              id={`use-score-percentage-${data.context}`}
              aria-label="Grade using percentages"
              checked={usePercentage}
              onChange={(event) => {
                const next = event.target.checked;
                window.localStorage.manual_grading_score_use = next ? 'percentage' : 'points';
                document.dispatchEvent(new Event(SCORE_DISPLAY_CHANGE_EVENT));
              }}
            />
            <Form.Label className="mb-0" htmlFor={`use-score-percentage-${data.context}`}>
              Percentage
            </Form.Label>
          </li>
        )}

        {data.showInstanceQuestionGroup && data.context === 'main' && (
          <InstanceQuestionGroupSelector
            disabled={data.disabled}
            groups={data.instanceQuestionGroups}
            selectedGroupId={formState.selectedGroupId}
            updateUrl={data.manualInstanceQuestionGroupUrl}
            onChange={(selectedGroupId) =>
              setFormState((current) => ({ ...current, selectedGroupId }))
            }
          />
        )}

        {data.graderGuidelinesRendered && (
          <li className="list-group-item">
            <div className="mb-1">Guidelines:</div>
            <div
              className="markdown-body mt-3"
              data-testid="grader-guidelines"
              // The server handles Markdown, Mustache substitution, and template-error escaping.
              // oxlint-disable-next-line react/no-danger
              dangerouslySetInnerHTML={{ __html: data.graderGuidelinesRendered }}
            />
          </li>
        )}

        {(data.aiGradingInfo || data.gradedByHumanName) && (
          <li className="list-group-item">
            <div className="d-flex align-items-center flex-wrap gap-1">
              <span>Graded by:</span>
              {data.aiGradingInfo && (
                <span className="badge text-bg-light border fw-medium">AI</span>
              )}
              {data.aiGradingInfo && data.gradedByHumanName && <span>+</span>}
              {data.gradedByHumanName && <span>{data.gradedByHumanName}</span>}
              {data.aiGradingInfo && (
                <a
                  href="#ai-grading-explanation"
                  data-show-grading-content="ai-grading-explanation"
                  className="btn btn-sm btn-link p-0 ms-auto text-decoration-none d-inline-flex align-items-center"
                  onClick={(event) => {
                    event.preventDefault();
                    document.getElementById('ai-grading-explanation')?.scrollIntoView({
                      behavior: 'smooth',
                      block: 'start',
                    });
                  }}
                >
                  <i className="bi bi-stars me-1" aria-hidden="true" />
                  View AI explanation
                </a>
              )}
            </div>
            {data.aiGradingInfo && data.gradedByHumanName && (
              <div className="text-muted small mt-1">Human grading always takes priority</div>
            )}
          </li>
        )}

        <li className="list-group-item">
          <GradingPoints
            context={data.context}
            disabled={data.disabled}
            editing={false}
            label="Manual"
            maxPoints={data.assessmentQuestion.maxManualPoints}
            percentageValue={formState.manualPercentage}
            pointsValue={formState.manualPoints}
            showEditButton={false}
            showInput={!data.rubricData}
            showPercentage={maxPoints > 0}
            type="manual"
            usePercentage={usePercentage}
            onEnableEditing={() => {}}
            onPointsChange={(value) =>
              editGrade((current) => ({
                ...current,
                manualPercentage: value
                  ? percentageValue(
                      Number(value),
                      data.assessmentQuestion.maxManualPoints || maxPoints,
                    )
                  : '',
                manualPoints: value,
              }))
            }
            onPercentageChange={(value) =>
              editGrade((current) => ({
                ...current,
                manualPercentage: value,
                manualPoints: value
                  ? pointsValue(
                      (Number(value) * (data.assessmentQuestion.maxManualPoints || maxPoints)) /
                        100,
                    )
                  : '',
              }))
            }
          />
          {!showRubricWithTotal && rubricInput}
        </li>

        {showAutoPoints && (
          <>
            <li className="list-group-item">
              <GradingPoints
                context={data.context}
                disabled={data.disabled}
                editing={formState.autoEditing}
                label="Auto"
                maxPoints={data.assessmentQuestion.maxAutoPoints}
                percentageValue={formState.autoPercentage}
                pointsValue={formState.autoPoints}
                showEditButton={!data.disabled}
                showInput={false}
                showPercentage={maxPoints > 0}
                type="auto"
                usePercentage={usePercentage}
                onEnableEditing={() =>
                  setFormState((current) => ({ ...current, autoEditing: true }))
                }
                onPointsChange={(value) =>
                  editGrade((current) => ({
                    ...current,
                    autoPercentage: value
                      ? percentageValue(
                          Number(value),
                          data.assessmentQuestion.maxAutoPoints || maxPoints,
                        )
                      : '',
                    autoPoints: value,
                  }))
                }
                onPercentageChange={(value) =>
                  editGrade((current) => ({
                    ...current,
                    autoPercentage: value,
                    autoPoints: value
                      ? pointsValue(
                          (Number(value) * (data.assessmentQuestion.maxAutoPoints || maxPoints)) /
                            100,
                        )
                      : '',
                  }))
                }
              />
            </li>
            <li className="list-group-item">
              <TotalPoints
                maxPoints={maxPoints}
                percentageValue={percentageValue(totalPoints, maxPoints)}
                pointsValue={pointsValue(totalPoints)}
                usePercentage={usePercentage}
              />
              {showRubricWithTotal && rubricInput}
            </li>
          </>
        )}

        <li className="list-group-item">
          <Form.Label htmlFor={`submission-feedback-${data.context}`}>
            Feedback:
            {editShortcuts && (
              <kbd aria-hidden="true" className="pl-kbd kbd-semi-transparent mb-1 ms-2">
                F
              </kbd>
            )}
          </Form.Label>
          <Form.Control
            ref={feedbackRef}
            as="textarea"
            id={`submission-feedback-${data.context}`}
            name="submission_note"
            readOnly={data.disabled}
            aria-describedby={`submission-feedback-help-${data.context}`}
            data-key-binding={editShortcuts ? 'f' : undefined}
            value={formState.feedback}
            style={{ minHeight: '1em' }}
            onChange={(event) =>
              editGrade((current) => ({ ...current, feedback: event.target.value }))
            }
          />
          <Form.Text id={`submission-feedback-help-${data.context}`} muted>
            Markdown formatting, such as *<em>emphasis</em>* or <code>`code`</code>, is permitted
            and will be used to format the feedback when presented to the student.
          </Form.Text>
        </li>

        {data.context !== 'existing' && data.openIssueIds.length > 0 && (
          <li className="list-group-item">
            {data.openIssueIds.map((id) => (
              <Form.Check
                key={id}
                type="checkbox"
                id={`close-issue-checkbox-${data.context}-${id}`}
                name="unsafe_issue_ids_close"
                value={id}
                checked={formState.closeIssueIds.has(id)}
                label={`Close issue #${id}`}
                onChange={(event) =>
                  setFormState((current) => {
                    const closeIssueIds = new Set(current.closeIssueIds);
                    if (event.target.checked) {
                      closeIssueIds.add(id);
                    } else {
                      closeIssueIds.delete(id);
                    }
                    return { ...current, closeIssueIds };
                  })
                }
              />
            ))}
          </li>
        )}

        {(fileReview || gradeMutation.isError || removeLinkedComments.isError) && (
          <li className="list-group-item">
            {fileReview && (
              <Alert variant="warning" className="mb-0">
                <Alert.Heading as="h3" className="h6">
                  Review changed annotations
                </Alert.Heading>
                <p>Your grade has not been submitted. Your points and feedback are still here.</p>
                {fileReview.files.length ? (
                  <>
                    <p className="mb-1">
                      Review the saved file annotations in a new tab, then return here to grade.
                    </p>
                    <ul>
                      {fileReview.files.map(({ name, url }) => (
                        <li key={name}>
                          <a href={url} target="_blank" rel="noreferrer">
                            Review {name}
                          </a>
                        </li>
                      ))}
                    </ul>
                  </>
                ) : (
                  <p>There are no saved file annotations for this submission.</p>
                )}
                {fileReview.submissionId === data.submission.id ? (
                  <Form.Check
                    id={`review-file-annotations-${data.context}`}
                    label="I have reviewed these file changes"
                    checked={editor.filesReviewed}
                    onChange={(event) => editor.setFilesReviewed(event.target.checked)}
                  />
                ) : (
                  <p>
                    The submission changed. Return to the grading page to review the current
                    submission.
                  </p>
                )}
              </Alert>
            )}
            {gradeMutation.isError && (
              <Alert variant="danger" className="mb-0">
                {gradeMutation.error.message}
              </Alert>
            )}
            {removeLinkedComments.isError && (
              <Alert
                variant="danger"
                className="mb-0"
                dismissible
                onClose={removeLinkedComments.reset}
              >
                {removeLinkedComments.error.message}
              </Alert>
            )}
          </li>
        )}
        <InstanceQuestionGradingActions
          gradeDisabled={gradeDisabled}
          aiGradingMode={data.aiGradingMode}
          context={data.context}
          disabled={data.disabled}
          editShortcuts={editShortcuts}
          gradeButtonRef={gradeButtonRef}
          graders={data.graders}
          nextButtonRef={nextButtonRef}
          selectedGroupId={formState.selectedGroupId}
          showNextShortcut={showNextShortcut}
          showSubmissionsAssignedToMeOnly={formState.showSubmissionsAssignedToMeOnly}
          skipGradedSubmissions={formState.skipGradedSubmissions}
          skipText={data.skipText}
          onShowSubmissionsAssignedToMeOnlyChange={(value) =>
            setFormState((current) => ({
              ...current,
              showSubmissionsAssignedToMeOnly: value,
            }))
          }
          onSkipGradedSubmissionsChange={(value) =>
            setFormState((current) => ({ ...current, skipGradedSubmissions: value }))
          }
        />
        {queue && (
          <GradingDraftStatus
            data={data}
            status={status}
            queue={queue}
            discardError={discard.error}
            onDiscard={() => discard.mutate()}
            onRetry={saveDrafts}
          />
        )}
      </ul>
    </form>
  );
  return (
    <>
      {annotationEditor?.render(queue, data.rubricData?.annotationItems)}
      {form}
    </>
  );
}

const noopSubscribe = () => () => {};

function GradingPage({ data, draftClient, files, conflict }: GradingPageProps) {
  // Both the editor and conflict dialog use portals outside the server-rendered grading panel.
  const hydrated = useSyncExternalStore(
    noopSubscribe,
    () => true,
    () => false,
  );
  const target = hydrated && files ? document.getElementById('manual-grading-editor') : null;
  const [client] = useState(() => draftClient && createAssessmentQuestionTrpcClient(draftClient));
  const editor = useSubmissionFileEditor(files, client, target, data.submission.annotationVersions);
  return (
    <>
      <InstanceQuestionGradingPanelInner data={data} client={client} editor={editor} />
      {hydrated && conflict && (
        <InstanceQuestionGradingConflictModal
          {...conflict}
          renderPanel={(panel) => (
            <InstanceQuestionGradingPanelInner
              data={panel}
              editor={panel.disabled ? undefined : editor}
            />
          )}
        />
      )}
    </>
  );
}

export function InstanceQuestionGradingPanel(props: GradingPageProps) {
  const [queryClient] = useState(() => new QueryClient());
  return (
    <QueryClientProviderDebug client={queryClient}>
      <NuqsAdapter search={props.files?.search ?? ''}>
        <GradingPage {...props} />
      </NuqsAdapter>
    </QueryClientProviderDebug>
  );
}

InstanceQuestionGradingPanel.displayName = 'InstanceQuestionGradingPanel';
