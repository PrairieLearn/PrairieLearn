import {
  getSubmissionAnnotationKind,
  getSubmissionFilesByName,
  withSubmissionFileLabels,
} from '../../../lib/submission-files.js';

export function getSubmittedGradingFiles({
  submittedAnswer,
  urlPrefix,
  instanceQuestionId,
  submissionId,
}: {
  submittedAnswer: unknown;
  urlPrefix: string;
  instanceQuestionId: string;
  submissionId: string;
}) {
  const baseUrl = `${urlPrefix}/instance_question/${instanceQuestionId}/submission/${submissionId}/file`;
  return withSubmissionFileLabels(
    Array.from(getSubmissionFilesByName(submittedAnswer), ([fileName, file]) => ({
      fileName,
      kind: file && getSubmissionAnnotationKind(file),
      url: `${baseUrl}/${encodeURIComponent(fileName)}`,
    })),
  );
}

export type SubmittedGradingFile = ReturnType<typeof getSubmittedGradingFiles>[number];
