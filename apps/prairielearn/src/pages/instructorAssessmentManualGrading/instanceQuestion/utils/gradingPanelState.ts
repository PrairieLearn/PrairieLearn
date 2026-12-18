import type { ManualGradeDraft } from '../../../../lib/manual-grading-draft.js';
import type {
  GradingFormState,
  InstanceQuestionGradingPanelProps,
} from '../components/InstanceQuestionGradingPanel.types.js';

export function roundPoints(points: number): number {
  return Math.round(points * 100) / 100;
}

export function pointsValue(points: number): string {
  return `${roundPoints(points) || 0}`;
}

export function percentageValue(points: number, maxPoints: number): string {
  return maxPoints ? pointsValue((points * 100) / maxPoints) : '0';
}

/**
 * Creates controlled form state from the latest server data. When `current` is provided during an
 * in-place panel refresh, unsaved grader input is preserved while selections for rubric items that
 * no longer exist are discarded.
 */
export function createFormState(
  data: InstanceQuestionGradingPanelProps,
  current?: GradingFormState,
): GradingFormState {
  const draft = data.draft?.grade;
  if (!current && draft) {
    current = {
      ...draft,
      selectedRubricItemIds: new Set(draft.selectedRubricItemIds),
      showAdjustment: draft.adjustmentPoints !== '',
      closeIssueIds: new Set(),
      selectedGroupId: data.selectedInstanceQuestionGroupId,
      skipGradedSubmissions: data.skipGradedSubmissions,
      showSubmissionsAssignedToMeOnly: data.showSubmissionsAssignedToMeOnly,
    };
  }
  const maxRubricPoints = data.rubricData?.replaceAutoPoints
    ? data.assessmentQuestion.maxPoints
    : data.assessmentQuestion.maxManualPoints || data.assessmentQuestion.maxPoints;
  const rubricItemIds = new Set(data.rubricData?.items.map((item) => item.id));
  const selectedRubricItemIds = current
    ? new Set([...current.selectedRubricItemIds].filter((id) => rubricItemIds.has(id)))
    : new Set(
        Object.entries(data.submission.rubricGrading?.rubricItems ?? {})
          .filter(([, item]) => item.score)
          .map(([id]) => id),
      );
  const adjustmentPoints = current
    ? current.adjustmentPoints
    : data.submission.rubricGrading?.adjustPoints
      ? pointsValue(data.submission.rubricGrading.adjustPoints)
      : '';
  const adjustmentPercentage = current
    ? current.adjustmentPercentage
    : adjustmentPoints
      ? percentageValue(Number(adjustmentPoints), maxRubricPoints)
      : '';

  return syncRubricScore(data, {
    adjustmentPercentage,
    adjustmentPoints,
    autoEditing: current?.autoEditing ?? false,
    autoPercentage: current?.autoEditing
      ? current.autoPercentage
      : percentageValue(
          data.instanceQuestion.autoPoints,
          data.assessmentQuestion.maxAutoPoints || data.assessmentQuestion.maxPoints,
        ),
    autoPoints: current?.autoEditing
      ? current.autoPoints
      : pointsValue(data.instanceQuestion.autoPoints),
    closeIssueIds: current?.closeIssueIds ?? new Set(),
    feedback: current?.feedback ?? data.submission.feedback,
    manualPercentage:
      current?.manualPercentage ??
      percentageValue(
        data.instanceQuestion.manualPoints,
        data.assessmentQuestion.maxManualPoints || data.assessmentQuestion.maxPoints,
      ),
    manualPoints: current?.manualPoints ?? pointsValue(data.instanceQuestion.manualPoints),
    selectedGroupId: current?.selectedGroupId ?? data.selectedInstanceQuestionGroupId,
    selectedRubricItemIds,
    showAdjustment: current?.showAdjustment ?? Boolean(data.submission.rubricGrading?.adjustPoints),
    showSubmissionsAssignedToMeOnly:
      current?.showSubmissionsAssignedToMeOnly ?? data.showSubmissionsAssignedToMeOnly,
    skipGradedSubmissions: current?.skipGradedSubmissions ?? data.skipGradedSubmissions,
  });
}

/**
 * Recomputes the manual score from the selected rubric items and adjustment. A rubric that replaces
 * auto points produces the total score, so its auto-point portion is subtracted before updating the
 * form's manual-point fields.
 */
export function syncRubricScore(
  data: InstanceQuestionGradingPanelProps,
  state: GradingFormState,
): GradingFormState {
  if (!data.rubricData) return state;

  const itemPoints = data.rubricData.items
    .filter((item) => state.selectedRubricItemIds.has(item.id))
    .reduce((sum, item) => sum + item.points, data.rubricData.startingPoints);
  const maxRubricPoints =
    (data.rubricData.replaceAutoPoints
      ? data.assessmentQuestion.maxPoints
      : data.assessmentQuestion.maxManualPoints) + data.rubricData.maxExtraPoints;
  const rubricPoints =
    Math.min(Math.max(roundPoints(itemPoints), data.rubricData.minPoints), maxRubricPoints) +
    Number(state.adjustmentPoints || 0);
  const manualPoints =
    rubricPoints - (data.rubricData.replaceAutoPoints ? Number(state.autoPoints) : 0);

  return {
    ...state,
    manualPercentage: percentageValue(
      manualPoints,
      data.assessmentQuestion.maxManualPoints || data.assessmentQuestion.maxPoints,
    ),
    manualPoints: pointsValue(manualPoints),
  };
}

export function draftFromForm(state: GradingFormState): ManualGradeDraft {
  return {
    adjustmentPercentage: state.adjustmentPercentage,
    adjustmentPoints: state.adjustmentPoints,
    autoEditing: state.autoEditing,
    autoPercentage: state.autoPercentage,
    autoPoints: state.autoPoints,
    manualPercentage: state.manualPercentage,
    manualPoints: state.manualPoints,
    selectedRubricItemIds: [...state.selectedRubricItemIds],
    feedback: state.feedback,
  };
}
