import type { RefObject } from 'react';

import type { PdfFileSource } from '../../../../../components/submission-file-annotations/pdf/load-pdf.js';
import type { RubricItem } from '../../../../../lib/submission-file-annotations/rubric.js';
import type {
  FileAnnotationSummary,
  SubmissionAnnotationKind,
  SubmissionFileAnnotationVersion,
} from '../../../../../lib/submission-files.js';
import type { SubmittedGradingFile } from '../../submission-file-grading.js';
import type { GradingDraftQueue } from '../../utils/gradingDraftQueue.js';

export type EditorFile = SubmittedGradingFile & { kind: SubmissionAnnotationKind };

export interface SubmissionFileEditorProps {
  files: EditorFile[];
  search: string;
  submissionId: string;
  instanceQuestionId: string;
  userId: string;
  courseInstanceId: string;
  assessmentId: string;
  pdfAssets: PdfFileSource['pdfAssets'];
  enableSingleKeyShortcuts: boolean;
}

export interface FileDraftSession {
  rubric?: RubricItem[];
  queue?: GradingDraftQueue;
  onSummary: (file: FileAnnotationSummary, pending: boolean) => void;
  onSaved: (version: SubmissionFileAnnotationVersion) => void;
}

export interface OpenDraft {
  save: () => Promise<void>;
  applyRemoval: (
    rubricItemId: string,
    version: SubmissionFileAnnotationVersion,
    previousRevision: number | undefined,
  ) => boolean;
  jumpToComment: (rubricItemId: string, wrap: boolean, restart?: boolean) => boolean;
}

export interface FileDraftHandle extends OpenDraft {
  clearAnnotations: () => void;
}

export type EditorViewProps = SubmissionFileEditorProps &
  FileDraftSession & {
    summaries: FileAnnotationSummary[];
    groups: { title: string; files: EditorFile[]; file: EditorFile }[];
    active: boolean;
    file: EditorFile;
    draftRef: RefObject<OpenDraft | null>;
    initialRubricItemId?: string;
    onSelect: (file: EditorFile | null) => void;
  };
