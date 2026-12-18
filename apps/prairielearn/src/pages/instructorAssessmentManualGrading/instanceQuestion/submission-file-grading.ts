import { load } from 'cheerio';

import type { RubricData } from '../../../lib/manualGrading.types.js';
import type { RubricItem } from '../../../lib/submission-file-annotations/rubric.js';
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

export function getAnnotationRubric(rubric: RubricData): RubricItem[] {
  // selectRubricData returns active items in display order with submission-specific fields rendered.
  const plainText = (html: string) => load(html, null, false).root().text().trim();
  return rubric.rubric_items
    .filter(({ rubric_item }) => rubric_item.show_to_students !== 'never')
    .map(({ rubric_item, description_rendered, explanation_rendered }) => ({
      id: rubric_item.id,
      points: rubric_item.points,
      description: description_rendered ? plainText(description_rendered) : rubric_item.description,
      explanation: explanation_rendered ? plainText(explanation_rendered) : rubric_item.explanation,
    }));
}
