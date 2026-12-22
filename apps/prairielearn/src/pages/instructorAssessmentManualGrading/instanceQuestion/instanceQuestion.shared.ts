import { partition } from 'es-toolkit';

import {
  type SubmissionFileAnnotationVersion,
  usesPassageAnnotations,
} from '../../../lib/submission-files.js';

import type { SubmittedGradingFile } from './submission-file-grading.js';

const fileNameCollator = new Intl.Collator('en', { sensitivity: 'base', numeric: true });

export function groupSubmittedFiles<T extends SubmittedGradingFile>(files: T[]) {
  const [text, documents] = partition(
    [...files].sort((a, b) => fileNameCollator.compare(a.fileName, b.fileName)),
    ({ kind }) => kind !== null && usesPassageAnnotations(kind),
  );
  return [
    { title: 'Text', files: text },
    { title: 'Documents', files: documents },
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
