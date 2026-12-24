import z from 'zod';

import type { SubmissionSummary, SubmissionWithDetails } from '../components/SubmissionPanel.js';

import { IssueSchema, type Variant } from './db-types.js';
import type { RubricData } from './manualGrading.types.js';

export interface SubmissionPanels {
  submissionPanel: string | null;
  extraHeadersHtml: string | null;
  answerPanel?: string | null;
  questionScorePanel?: string | null;
  assessmentScorePanel?: string | null;
  questionPanelFooter?: string | null;
  questionNavNextButton?: string | null;
}

export const IssueRenderDataSchema = IssueSchema.extend({
  // Nullable from left join.
  user_uid: z.string().nullable(),
  user_name: z.string().nullable(),
  user_email: z.string().nullable(),
});

export type IssueRenderData = z.infer<typeof IssueRenderDataSchema>;

export interface QuestionUrls {
  questionUrl: string;
  newVariantUrl: string;
  tryAgainUrl: string;
  reloadUrl: string;
  clientFilesQuestionUrl: string;
  calculationQuestionFileUrl: string;
  calculationQuestionGeneratedFileUrl: string;
  clientFilesCourseUrl: string;
  clientFilesQuestionGeneratedFileUrl: string;
  baseUrl: string;
  externalImageCaptureUrl: string | null;
  workspaceUrl?: string;
}

/**
 * All properties that are added to the locals by {@link getAndRenderVariant}.
 */
export interface ResLocalsQuestionRenderAdded extends QuestionUrls {
  question_is_shared: boolean;
  variant: Variant;
  showCorrectAnswer: boolean;
  submission: SubmissionWithDetails | null;
  submissions: SubmissionSummary[];
  /** The variant's submissions, including any left out of `submissions`. */
  submission_count: number;
  extraHeadersHtml: string;
  questionHtml: string;
  submissionHtmls: string[];
  answerHtml: string;
  issues: IssueRenderData[];
  questionJsonBase64: string | undefined;
}

export interface ResLocalsInstanceQuestionRenderAdded {
  rubric_data: RubricData | null | undefined;
  allowGradeLeftMs: number;
}

interface ResLocalsBuildLocals {
  showGradeButton: boolean;
  showSaveButton: boolean;
  disableGradeButton: boolean;
  disableSaveButton: boolean;
  showNewVariantButton: boolean;
  showTryAgainButton: boolean;
  showCorrectAnswer: boolean;
  showGradingRequested: boolean;
  allowAnswerEditing: boolean;
  hasAttemptsOtherVariants: boolean;
  variantAttemptsLeft: number;
  variantAttemptsTotal: number;
  submissions: SubmissionSummary[];
  variantToken: string;
  jobSequenceTokens: Record<string, string>;
}

export type ResLocalsQuestionRender = ResLocalsBuildLocals & ResLocalsQuestionRenderAdded;
export type ResLocalsInstanceQuestionRender = ResLocalsQuestionRender &
  ResLocalsInstanceQuestionRenderAdded;
