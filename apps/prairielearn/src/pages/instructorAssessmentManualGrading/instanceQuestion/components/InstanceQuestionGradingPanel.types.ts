import type { ManualGradeDraft, ManualGradingState } from '../../../../lib/manual-grading-draft.js';
import type { RubricItem } from '../../../../lib/submission-file-annotations/rubric.js';
import type {
  FileAnnotationSummary,
  SubmissionFileAnnotationVersion,
} from '../../../../lib/submission-files.js';

export type ManualGradingContext = 'conflicting' | 'existing' | 'main';

export interface GradingPanelRubricData {
  annotationItems?: RubricItem[];
  maxExtraPoints: number;
  minPoints: number;
  replaceAutoPoints: boolean;
  startingPoints: number;
  items: {
    descriptionRendered: string;
    explanationRendered: string;
    graderNoteRendered: string;
    id: string;
    keyBinding: string | null;
    points: number;
  }[];
}

export interface InstanceQuestionGradingPanelProps {
  draft?: ManualGradingState;
  context: ManualGradingContext;
  disabled: boolean;
  aiGradingMode: boolean;
  assessmentQuestion: {
    maxAutoPoints: number;
    maxManualPoints: number;
    maxPoints: number;
  };
  instanceQuestion: {
    autoPoints: number;
    manualPoints: number;
    modifiedAt: string;
  };
  submission: {
    feedback: string;
    id: string;
    annotationVersions?: SubmissionFileAnnotationVersion[];
    rubricGrading: {
      adjustPoints: number;
      rubricItems: Record<string, { score: number }> | null;
    } | null;
  };
  graders: { id: string; name: string; uid: string }[];
  graderGuidelinesRendered: string | null;
  gradedByHumanName: string | null;
  aiGradingInfo: {
    selectedRubricItemIds: string[];
    submissionManuallyGraded: boolean;
  } | null;
  openIssueIds: string[];
  rubricData: GradingPanelRubricData | null;
  showInstanceQuestionGroup: boolean;
  instanceQuestionGroups: {
    description: string;
    id: string;
    name: string;
  }[];
  selectedInstanceQuestionGroupId: string | null;
  manualInstanceQuestionGroupUrl: string;
  skipGradedSubmissions: boolean;
  showSubmissionsAssignedToMeOnly: boolean;
  skipText: string;
  enableSingleKeyShortcuts: boolean;
  csrfToken: string;
}

export interface GradingFormState extends Omit<ManualGradeDraft, 'selectedRubricItemIds'> {
  closeIssueIds: Set<string>;
  selectedGroupId: string | null;
  selectedRubricItemIds: Set<string>;
  fileAnnotations: FileAnnotationSummary[];
  showAdjustment: boolean;
  showSubmissionsAssignedToMeOnly: boolean;
  skipGradedSubmissions: boolean;
}
