import { z } from 'zod';

import { loadSqlEquiv, queryOptionalRow, queryRows } from '@prairielearn/postgres';
import { IdSchema } from '@prairielearn/zod';

import {
  RichTextContentSchema,
  parseRichTextDocument,
} from '../lib/submission-file-annotations/passage.js';
import { parseDocument } from '../lib/submission-file-annotations/pdf.js';
import {
  SubmissionAnnotationKindSchema,
  annotationPdfFileName,
  usesPassageAnnotations,
} from '../lib/submission-files.js';

const sql = loadSqlEquiv(import.meta.url);

/** Only call for submissions whose feedback the requester is authorized to see. */
export async function listPublishedSubmissionFileAnnotations(
  submissionIds: string[],
  history?: { instanceQuestionId: string },
) {
  if (!submissionIds.length) return [];
  return await queryRows(
    sql.select_published_files,
    {
      submission_ids: submissionIds,
      supported_kinds: SubmissionAnnotationKindSchema.exclude(['code', 'html']).options,
      variant_id: null,
      historical_grading_job_id: null,
      instance_question_id: history?.instanceQuestionId ?? null,
      for_history: !!history,
      revision_id: null,
      include_document: false,
      include_pdf: false,
    },
    z.object({
      id: IdSchema,
      kind: SubmissionAnnotationKindSchema,
      file_name: z.string(),
      submission_id: IdSchema,
      grading_job_id: IdSchema,
    }),
  );
}

export type PublishedSubmissionFileAnnotation = Awaited<
  ReturnType<typeof listPublishedSubmissionFileAnnotations>
>[number];

type FileScope = {
  instanceQuestionId: string;
  submissionId: string;
  revisionId: string;
} & ({ view: 'student'; variantId: string } | { view: 'history'; gradingJobId: string });

function fileParams(scope: FileScope) {
  return {
    submission_ids: [scope.submissionId],
    supported_kinds: SubmissionAnnotationKindSchema.exclude(['code', 'html']).options,
    instance_question_id: scope.instanceQuestionId,
    revision_id: scope.revisionId,
    variant_id: scope.view === 'student' ? scope.variantId : null,
    historical_grading_job_id: scope.view === 'history' ? scope.gradingJobId : null,
    for_history: scope.view === 'history',
  };
}

export async function selectOptionalPublishedFileAnnotation(scope: FileScope) {
  const row = await queryOptionalRow(
    sql.select_published_files,
    { ...fileParams(scope), include_document: true, include_pdf: false },
    z.object({
      file_name: z.string(),
      kind: SubmissionAnnotationKindSchema,
      document: z.unknown(),
      source_sha256: z.string().nullable(),
      presentation: z.unknown(),
    }),
  );
  if (!row) return null;
  if (usesPassageAnnotations(row.kind)) {
    if (!row.source_sha256) throw new Error('The published text source hash is missing.');
    const presentation = RichTextContentSchema.parse(row.presentation);
    return {
      kind: row.kind,
      file_name: row.file_name,
      presentation,
      document: parseRichTextDocument(row.document, row.source_sha256, presentation),
    };
  }
  return { kind: row.kind, file_name: row.file_name, document: parseDocument(row.document) };
}

export async function selectOptionalPublishedFileAnnotationPdf(scope: FileScope) {
  const row = await queryOptionalRow(
    sql.select_published_files,
    { ...fileParams(scope), include_document: false, include_pdf: true },
    z.object({
      file_name: z.string(),
      kind: SubmissionAnnotationKindSchema.exclude(['html', 'code']),
      pdf_key: z.string(),
    }),
  );
  return row && { file_name: annotationPdfFileName(row.file_name, row.kind), pdf_key: row.pdf_key };
}
