import { z } from 'zod';

import { doWithLock } from '@prairielearn/named-locks';
import {
  execute,
  loadSqlEquiv,
  queryOptionalRow,
  queryScalar,
  runInTransactionAsync,
} from '@prairielearn/postgres';
import { IdSchema } from '@prairielearn/zod';

import { uploadToS3 } from '../lib/aws.js';
import { config } from '../lib/config.js';
import {
  SubmissionFileAnnotationRenditionSchema,
  SubmissionFileAnnotationSchema,
} from '../lib/db-types.js';
import { getFileStoreS3Bucket } from '../lib/file-store.js';
import { SubmissionFileAnnotationError } from '../lib/submission-file-annotations/error.js';
import {
  RichTextContentSchema,
  parseRichTextDocument,
} from '../lib/submission-file-annotations/passage.js';
import {
  PdfPresentationSchema,
  createDocument,
  parseDocument,
} from '../lib/submission-file-annotations/pdf.js';
import {
  decodeAnnotationSource,
  prepareRendition,
} from '../lib/submission-file-annotations/prepare.js';
import {
  annotationPdfFileName,
  submissionCodeLanguage,
  usesPassageAnnotations,
} from '../lib/submission-files.js';

const sql = loadSqlEquiv(import.meta.url);
const RenditionPayloadSchema = SubmissionFileAnnotationRenditionSchema.pick({
  id: true,
  kind: true,
  presentation: true,
  pdf_key: true,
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
    z.object({ files: z.unknown(), database_name: z.string() }),
  );
  if (!source) throw new SubmissionFileAnnotationError('NOT_FOUND', 'Submission file not found.');
  const { bytes, kind, sourceSha256 } = decodeAnnotationSource(source.files, scope.fileName);
  const key = {
    submission_id: scope.submissionId,
    file_name: scope.fileName,
    kind,
    source_sha256: sourceSha256,
  };
  return { bytes, key, databaseName: source.database_name };
}

type Source = Awaited<ReturnType<typeof selectSource>>;

function sourceChanged() {
  return new SubmissionFileAnnotationError(
    'CONFLICT',
    'The submitted file changed. Reload before continuing.',
  );
}

function renditionKey(key: Source['key']) {
  return {
    ...key,
    code_language: key.kind === 'code' ? submissionCodeLanguage(key.file_name) : null,
  };
}

async function prepareFirstRendition(scope: SourceScope, { key, bytes, databaseName }: Source) {
  const lookup = renditionKey(key);
  const { kind, source_sha256, code_language } = lookup;
  // Lock names are retained. A bounded set of slots serializes identical uploads across submissions.
  const slot = source_sha256.slice(0, 4);
  return await doWithLock(`annotation-rendition:${slot}`, { timeout: 60_000 }, async () => {
    async function attach(id: string) {
      const { key: current } = await selectSource(scope);
      if (current.source_sha256 !== source_sha256 || current.kind !== kind) throw sourceChanged();
      await execute(sql.attach_rendition, {
        id,
        submission_id: key.submission_id,
        file_name: key.file_name,
      });
    }

    // Hold the rendition's key-share lock until this submission has its own reference.
    const existing = await runInTransactionAsync(async () => {
      const row = await queryOptionalRow(
        sql.select_rendition,
        { ...lookup, submission_id: null },
        RenditionPayloadSchema,
      );
      if (row) await attach(row.id);
      return row;
    });
    if (existing) return existing;

    const { pdf, presentation } = await prepareRendition(kind, key.file_name, bytes, source_sha256);
    // Local development and test databases share the same S3 bucket.
    const prefix = config.devMode ? `${encodeURIComponent(databaseName)}/` : '';
    const pdfKey = pdf ? `submission-file-annotations/${prefix}${kind}/${source_sha256}.pdf` : null;
    const id = await queryScalar(
      sql.stage_rendition,
      {
        kind,
        source_sha256,
        code_language,
        pdf_key: pdfKey,
        presentation: JSON.stringify(presentation),
      },
      IdSchema,
    );
    if (pdf && pdfKey) await uploadToS3(getFileStoreS3Bucket(), pdfKey, null, false, pdf);
    await runInTransactionAsync(() => attach(id));
    return { id, kind, presentation, pdf_key: pdfKey };
  });
}

async function getPresentation(scope: SourceScope, source: Source) {
  let rendition = await queryOptionalRow(
    sql.select_rendition,
    renditionKey(source.key),
    RenditionPayloadSchema,
  );
  if (!rendition) {
    rendition = await prepareFirstRendition(scope, source);
  }
  if (usesPassageAnnotations(rendition.kind)) {
    return {
      kind: rendition.kind,
      presentation: RichTextContentSchema.parse(rendition.presentation),
    };
  }
  const { fingerprint, pages } = PdfPresentationSchema.parse(rendition.presentation);
  return {
    kind: rendition.kind,
    empty: createDocument(
      fingerprint,
      annotationPdfFileName(scope.fileName, rendition.kind),
      pages,
    ),
  };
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
