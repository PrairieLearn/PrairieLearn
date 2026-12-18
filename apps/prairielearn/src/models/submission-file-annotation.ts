import { z } from 'zod';

import {
  execute,
  loadSqlEquiv,
  queryOptionalRow,
  queryRow,
  runInTransactionAsync,
} from '@prairielearn/postgres';

import {
  SubmissionFileAnnotationRenditionSchema,
  SubmissionFileAnnotationSchema,
} from '../lib/db-types.js';
import { SubmissionFileAnnotationError } from '../lib/submission-file-annotations/error.js';
import {
  RichTextContentSchema,
  parseRichTextDocument,
} from '../lib/submission-file-annotations/passage.js';
import { parseDocument } from '../lib/submission-file-annotations/pdf.js';
import {
  decodeAnnotationSource,
  describeSubmissionPdf,
  prepareRendition,
} from '../lib/submission-file-annotations/prepare.js';
import { usesPassageAnnotations } from '../lib/submission-files.js';

const sql = loadSqlEquiv(import.meta.url);
const RenditionPayloadSchema = SubmissionFileAnnotationRenditionSchema.pick({
  kind: true,
  presentation: true,
  pdf: true,
});

interface SourceScope {
  submissionId: string;
  instanceQuestionId?: string;
  fileName: string;
  assessmentQuestionId: string;
  assessmentId: string;
  courseInstanceId: string;
}

async function selectSource(scope: SourceScope) {
  const source = await queryOptionalRow(
    sql.select_source,
    {
      submission_id: scope.submissionId,
      file_name: scope.fileName,
      instance_question_id: scope.instanceQuestionId ?? null,
      assessment_question_id: scope.assessmentQuestionId,
      assessment_id: scope.assessmentId,
      course_instance_id: scope.courseInstanceId,
    },
    z.object({ files: z.unknown() }),
  );
  if (!source) throw new SubmissionFileAnnotationError('NOT_FOUND', 'Submission file not found.');
  const { bytes, kind, sourceSha256 } = decodeAnnotationSource(source.files, scope.fileName);
  const key = {
    submission_id: scope.submissionId,
    file_name: scope.fileName,
    kind,
    source_sha256: sourceSha256,
  };
  return { bytes, key };
}

type Source = Awaited<ReturnType<typeof selectSource>>;

function sourceChanged() {
  return new SubmissionFileAnnotationError(
    'CONFLICT',
    'The submitted file changed. Reload before continuing.',
  );
}

async function getPresentation(scope: SourceScope, { key, bytes }: Source) {
  if (key.kind === 'pdf') {
    return {
      kind: key.kind,
      empty: await describeSubmissionPdf(bytes, scope.fileName, key.source_sha256),
    };
  }
  const params = { ...key, include_pdf: false };
  let rendition = await queryOptionalRow(sql.select_rendition, params, RenditionPayloadSchema);
  if (!rendition) {
    // Convert outside the transaction. If two requests prepare different
    // PDF bytes, both use the first stored result for this exact upload.
    const { pdf, presentation } = await prepareRendition(key.kind, scope.fileName, bytes);
    const values = { ...key, pdf, presentation: JSON.stringify(presentation) };
    rendition = await runInTransactionAsync(async () => {
      const { key: current } = await selectSource(scope);
      if (current.source_sha256 !== key.source_sha256 || current.kind !== key.kind) {
        throw sourceChanged();
      }
      await execute(sql.insert_rendition, values);
      return await queryRow(sql.select_rendition, params, RenditionPayloadSchema);
    });
  }
  if (usesPassageAnnotations(rendition.kind)) {
    return {
      kind: rendition.kind,
      presentation: RichTextContentSchema.parse(rendition.presentation),
    };
  }
  return { kind: rendition.kind, empty: parseDocument(rendition.presentation) };
}

export async function loadSubmissionFileAnnotations(scope: SourceScope) {
  const source = await selectSource(scope);
  const result = await getPresentation(scope, source);
  const row = await queryOptionalRow(
    sql.select_annotation,
    source.key,
    SubmissionFileAnnotationSchema,
  );
  const common = {
    sourceSha256: source.key.source_sha256,
    revision: row?.revision ?? 0,
  };
  if (result.presentation) {
    return {
      ...common,
      kind: result.kind,
      presentation: result.presentation,
      document: row
        ? parseRichTextDocument(row.document, common.sourceSha256, result.presentation)
        : null,
    };
  }
  return {
    ...common,
    kind: result.kind,
    pdfSha256: result.empty.document.fingerprint,
    document: row ? parseDocument(row.document, result.empty.document) : null,
  };
}
