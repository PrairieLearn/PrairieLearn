import { partition } from 'es-toolkit';

import type {
  SubmissionAnnotationKind,
  SubmissionFileAnnotationVersion,
} from '../../../lib/submission-files.js';

export function groupSubmittedFiles<T extends { kind: SubmissionAnnotationKind | null }>(
  files: T[],
  textLabel: string,
) {
  const [code, remaining] = partition(files, (file) => file.kind === 'code');
  const [text, other] = partition(remaining, (file) => file.kind === 'html');
  return [
    { title: 'Code files', files: code },
    { title: textLabel, files: text },
    { title: 'Other files', files: other },
  ].filter((group) => group.files.length > 0);
}

export const AI_GRADING_MODAL_OPEN_EVENT = 'ai-grading-modal-open';

export interface FileAnnotationGradeReview {
  submissionId: string;
  versions: SubmissionFileAnnotationVersion[];
  files: { name: string; url: string }[];
}

export interface FileAnnotationLocation {
  gradingUrl: string;
  submissionId: string;
  search: string;
}

export function getFileAnnotationUrl(
  { gradingUrl, submissionId, search }: FileAnnotationLocation,
  fileName: string,
) {
  const query = new URLSearchParams(search);
  query.set('annotation_submission_id', submissionId);
  query.set('annotate', fileName);
  return `${gradingUrl}?${query}`;
}
