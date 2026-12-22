import { isEqual } from 'es-toolkit';
import { z } from 'zod';

import { doWithLock } from '@prairielearn/named-locks';
import {
  execute,
  loadSqlEquiv,
  queryOptionalRow,
  queryRow,
  queryScalar,
  runInTransactionAsync,
} from '@prairielearn/postgres';
import { IdSchema } from '@prairielearn/zod';

import { uploadToS3 } from '../lib/aws.js';
import { config } from '../lib/config.js';
import {
  type Submission,
  type SubmissionFileAnnotation,
  SubmissionFileAnnotationRenditionSchema,
  SubmissionFileAnnotationSchema,
} from '../lib/db-types.js';
import { getFileStoreS3Bucket } from '../lib/file-store.js';
import {
  type AnnotationChanges,
  type DraftDocument,
  annotationAuditChanges,
  applyAnnotationChanges,
  documentMarks,
} from '../lib/submission-file-annotations/changes.js';
import { SubmissionFileAnnotationError } from '../lib/submission-file-annotations/error.js';
import {
  RichTextAnnotationDocumentSchema,
  RichTextContentSchema,
  createRichTextDocument,
  parseRichTextDocument,
} from '../lib/submission-file-annotations/passage.js';
import {
  PdfPresentationSchema,
  createDocument,
  parseDocument,
} from '../lib/submission-file-annotations/pdf.js';
import {
  decodeAnnotationSource,
  matchAnnotationSources,
  prepareRendition,
} from '../lib/submission-file-annotations/prepare.js';
import { removeRubricItemFromDocument } from '../lib/submission-file-annotations/remove-rubric-item.js';
import {
  MAX_SUBMISSION_ANNOTATION_BYTES,
  SubmissionAnnotationKindSchema,
  type SubmissionFileAnnotationVersion,
  SubmissionFileAnnotationVersionSchema,
  annotationPdfFileName,
  getAnnotationFileKey,
  submissionCodeLanguage,
  usesPassageAnnotations,
} from '../lib/submission-files.js';

import { insertAuditEvent } from './audit-event.js';

const sql = loadSqlEquiv(import.meta.url);
const SavedRevisionSchema = SubmissionFileAnnotationSchema.pick({ id: true, revision: true });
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

/** Carries the exact file revisions the grader must review before retrying this grade. */
export class FileAnnotationGradeConflict extends SubmissionFileAnnotationError {
  constructor(public versions: SubmissionFileAnnotationVersion[]) {
    super(
      'CONFLICT',
      'The saved annotations or submitted file changed. Review the files before grading.',
    );
  }
}

async function selectSource(scope: SourceScope) {
  // Keeping the submission row locked prevents its file bytes changing during a draft save.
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

async function getPresentation(scope: SourceScope, source: Source, allowPrepare: boolean) {
  let rendition = await queryOptionalRow(
    sql.select_rendition,
    renditionKey(source.key),
    RenditionPayloadSchema,
  );
  if (!rendition) {
    if (!allowPrepare) {
      throw new SubmissionFileAnnotationError(
        'CONFLICT',
        'Open the submitted file before saving annotations.',
      );
    }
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

export async function selectSubmissionFileAnnotationPreviewPdf(
  scope: SourceScope,
  sourceSha256: string,
) {
  const { key } = await selectSource(scope);
  if (usesPassageAnnotations(key.kind) || key.source_sha256 !== sourceSha256) return null;
  const row = await queryOptionalRow(
    sql.select_rendition,
    renditionKey(key),
    RenditionPayloadSchema,
  );
  return row?.pdf_key
    ? { file_name: annotationPdfFileName(scope.fileName, key.kind), pdf_key: row.pdf_key }
    : null;
}

export async function loadSubmissionFileAnnotations(scope: SourceScope) {
  const source = await selectSource(scope);
  const result = await getPresentation(scope, source, true);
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

function storedDocument(row: SubmissionFileAnnotation): DraftDocument {
  return usesPassageAnnotations(row.kind)
    ? RichTextAnnotationDocumentSchema.parse(row.document)
    : parseDocument(row.document);
}

interface DraftWriteScope {
  assessmentQuestionId: string;
  userId: string;
  authnUserId: string;
}

export async function saveSubmissionFileAnnotations({
  expectedRevision,
  selectedRubricItemIds,
  sourceSha256,
  changes,
  ...scope
}: SourceScope &
  DraftWriteScope & {
    expectedRevision: number;
    selectedRubricItemIds?: string[];
    sourceSha256: string;
    changes: AnnotationChanges;
  }) {
  return await runInTransactionAsync(async () => {
    const source = await selectSource(scope);
    const { key } = source;
    if (key.source_sha256 !== sourceSha256) throw sourceChanged();
    if ('imageRotation' in changes && key.kind !== 'image') {
      throw new SubmissionFileAnnotationError('BAD_REQUEST', 'Only images can be rotated.');
    }
    const prior = await queryOptionalRow(
      sql.select_annotation,
      key,
      SubmissionFileAnnotationSchema,
    );
    if ((prior?.revision ?? 0) !== expectedRevision) {
      throw new SubmissionFileAnnotationError(
        'CONFLICT',
        'These annotations were changed by another grader. Reload before saving.',
      );
    }
    const result = await getPresentation(scope, source, false);
    const previous = prior
      ? storedDocument(prior)
      : result.presentation
        ? createRichTextDocument(sourceSha256)
        : result.empty;
    // Existing comments may retain the wording of a retired criterion. Allow
    // moving those marks, but require every new reference to be selected.
    if (selectedRubricItemIds) {
      const selected = new Set(selectedRubricItemIds);
      const unselected = changes.upsert.filter(
        ({ annotation }) =>
          annotation.rubricEvidence && !selected.has(annotation.rubricEvidence.rubricItemId),
      );
      if (unselected.length) {
        const evidence = new Map(
          documentMarks(previous).map((mark) => [mark.id, mark.rubricEvidence]),
        );
        if (
          unselected.some(
            ({ annotation }) => !isEqual(evidence.get(annotation.id), annotation.rubricEvidence),
          )
        ) {
          throw new SubmissionFileAnnotationError(
            'BAD_REQUEST',
            'Select the rubric items referenced by the annotations.',
          );
        }
      }
    }
    let validated;
    try {
      const document = applyAnnotationChanges(previous, changes);
      validated = result.presentation
        ? parseRichTextDocument(document, sourceSha256, result.presentation)
        : parseDocument(document, result.empty.document);
    } catch (error) {
      throw new SubmissionFileAnnotationError(
        'BAD_REQUEST',
        error instanceof Error ? error.message : 'Invalid annotation document.',
      );
    }
    const revision = await writeDraft(scope, { key, prior, previous }, validated);
    return { revision };
  });
}

/** The caller holds the submission lock for the duration of the write and its audit event. */
async function writeDraft(
  { userId, authnUserId, assessmentQuestionId }: DraftWriteScope,
  {
    key,
    prior,
    previous,
  }: {
    key: Source['key'];
    prior: SubmissionFileAnnotation | null;
    previous: DraftDocument;
  },
  document: DraftDocument,
) {
  const audit = annotationAuditChanges(previous, document);
  if (!audit) return prior?.revision ?? 0;
  // Even small incremental edits can push the merged draft over the file limit.
  const json = JSON.stringify(document);
  if (Buffer.byteLength(json) > MAX_SUBMISSION_ANNOTATION_BYTES) {
    throw new SubmissionFileAnnotationError(
      'PAYLOAD_TOO_LARGE',
      'Annotation files must be smaller than 5 MB.',
    );
  }
  const next = await queryOptionalRow(
    sql.write_annotation,
    { ...key, expected_revision: prior?.revision ?? 0, document: json, user_id: userId },
    SavedRevisionSchema,
  );
  if (!next) {
    throw new SubmissionFileAnnotationError(
      'CONFLICT',
      'These annotations were changed by another grader. Reload before saving.',
    );
  }
  await insertAuditEvent({
    tableName: 'submission_file_annotations',
    action: prior ? 'update' : 'insert',
    actionDetail: prior ? 'document' : null,
    rowId: next.id,
    oldRow: prior ? { ...key, revision: prior.revision, ...audit.before } : null,
    newRow: { ...key, revision: next.revision, ...audit.after },
    agentUserId: userId,
    agentAuthnUserId: authnUserId,
    assessmentQuestionId,
    context: { submission_id: key.submission_id, file_name: key.file_name },
  });
  return next.revision;
}

/** Include only unambiguous files whose bytes still match their draft. */
async function selectCurrentDrafts(
  submissionId: string,
  submittedAnswer?: Submission['submitted_answer'],
) {
  const source = await queryOptionalRow(
    sql.select_draft_versions_and_files,
    {
      submission_id: submissionId,
      include_files: submittedAnswer === undefined,
      supported_kinds: SubmissionAnnotationKindSchema.options,
    },
    z.object({
      files: z.unknown(),
      drafts: z.array(SubmissionFileAnnotationVersionSchema),
    }),
  );
  if (!source) return [];
  return matchAnnotationSources(
    submittedAnswer === undefined ? { _files: source.files } : submittedAnswer,
    source.drafts,
  );
}

export async function selectSubmissionFileAnnotationVersions(
  submission: Pick<Submission, 'id' | 'submitted_answer'>,
) {
  return await selectCurrentDrafts(submission.id, submission.submitted_answer ?? undefined);
}

function reviewedVersionsMatch(
  drafts: SubmissionFileAnnotationVersion[],
  versions: SubmissionFileAnnotationVersion[],
) {
  const expected = new Map(versions.map((version) => [getAnnotationFileKey(version), version]));
  return (
    drafts.length === versions.length &&
    drafts.every((version) => {
      const match = expected.get(getAnnotationFileKey(version));
      return match?.sourceSha256 === version.sourceSha256 && match.revision === version.revision;
    })
  );
}

type RubricItemScope = Omit<SourceScope, 'fileName' | 'instanceQuestionId'> & {
  rubricItemId: string;
};

async function selectRubricItemDrafts({
  submissionId,
  assessmentQuestionId,
  assessmentId,
  courseInstanceId,
  rubricItemId,
}: RubricItemScope) {
  // Ordinary draft saves take FOR SHARE on this same row. The exclusive lock
  // also prevents a concurrent first save from adding an unreviewed file.
  const submission = await queryOptionalRow(
    sql.lock_submission_for_rubric_item,
    {
      submission_id: submissionId,
      assessment_question_id: assessmentQuestionId,
      assessment_id: assessmentId,
      course_instance_id: courseInstanceId,
      rubric_item_id: rubricItemId,
    },
    z.object({ id: z.string() }),
  );
  if (!submission) {
    throw new SubmissionFileAnnotationError('NOT_FOUND', 'Submission or rubric item not found.');
  }
  return await selectCurrentDrafts(submissionId);
}

async function loadDraft(submissionId: string, version: SubmissionFileAnnotationVersion) {
  const key = {
    submission_id: submissionId,
    file_name: version.fileName,
    kind: version.kind,
    source_sha256: version.sourceSha256,
  };
  const prior = await queryRow(sql.select_annotation, key, SubmissionFileAnnotationSchema);
  return { key, prior, previous: storedDocument(prior) };
}

export async function previewRubricItemRemoval(scope: RubricItemScope) {
  return await runInTransactionAsync(async () => {
    const drafts = await selectRubricItemDrafts(scope);
    const comments: string[] = [];
    drafts.sort((a, b) => a.fileName.localeCompare(b.fileName));
    for (const version of drafts) {
      if (!version.referencedRubricItemIds?.includes(scope.rubricItemId)) continue;
      const { previous } = await loadDraft(scope.submissionId, version);
      for (const mark of documentMarks(previous)) {
        if (mark.rubricEvidence?.rubricItemId !== scope.rubricItemId) continue;
        // Drawings keep their ink. Reference-only comments display the saved criterion.
        if ('kind' in mark && mark.kind !== 'text' && mark.kind !== 'comment') continue;
        const text = 'comment' in mark ? mark.comment : mark.text;
        comments.push(text || mark.rubricEvidence.description);
      }
    }
    return comments;
  });
}

export async function removeSubmissionFileAnnotationRubricItem({
  versions,
  ...scope
}: RubricItemScope &
  DraftWriteScope & {
    versions: SubmissionFileAnnotationVersion[];
  }) {
  return await runInTransactionAsync(async () => {
    const { submissionId, rubricItemId } = scope;
    const drafts = await selectRubricItemDrafts(scope);
    if (!reviewedVersionsMatch(drafts, versions)) {
      throw new SubmissionFileAnnotationError(
        'CONFLICT',
        'The saved annotations or submitted files changed. Reload before removing rubric feedback.',
      );
    }
    const updatedVersions: SubmissionFileAnnotationVersion[] = [];
    for (const version of drafts) {
      if (!version.referencedRubricItemIds?.includes(rubricItemId)) {
        updatedVersions.push(version);
        continue;
      }
      const draft = await loadDraft(submissionId, version);
      // Removing a link from a previously validated draft never changes a page or text anchor.
      const document = removeRubricItemFromDocument(draft.previous, rubricItemId);
      const revision = await writeDraft(scope, draft, document);
      updatedVersions.push({
        ...version,
        revision,
        hasAnnotations: documentMarks(document).length > 0,
        referencedRubricItemIds: version.referencedRubricItemIds.filter(
          (id) => id !== rubricItemId,
        ),
      });
    }
    return { versions: updatedVersions };
  });
}

async function publishFile(
  gradingJobId: string,
  key: Source['key'],
  revision: number,
  document: DraftDocument,
) {
  if (!usesPassageAnnotations(key.kind) && !('kind' in document)) {
    document.document.name = annotationPdfFileName(key.file_name, key.kind);
  }
  await execute(sql.publish_file, {
    ...renditionKey(key),
    grading_job_id: gradingJobId,
    draft_revision: revision,
    document: JSON.stringify(document),
  });
}

/** Called inside the grade transaction, after acquiring the submission write lock. */
export async function publishSubmissionFileAnnotations({
  submissionId,
  gradingJobId,
  expectedVersions,
  appliedRubricItemIds,
}: {
  submissionId: string;
  gradingJobId: string;
  expectedVersions: SubmissionFileAnnotationVersion[];
  appliedRubricItemIds: Set<string>;
}) {
  const drafts = await selectCurrentDrafts(submissionId);
  if (
    !reviewedVersionsMatch(drafts, expectedVersions) ||
    drafts.some((version) =>
      version.referencedRubricItemIds?.some((id) => !appliedRubricItemIds.has(id)),
    )
  ) {
    throw new FileAnnotationGradeConflict(drafts);
  }

  const annotatedDrafts = drafts.filter((version) => version.hasAnnotations);
  await execute(sql.insert_publication, {
    grading_job_id: gradingJobId,
    submission_id: submissionId,
    has_drafts: annotatedDrafts.length > 0,
  });
  for (const version of annotatedDrafts) {
    const { key, previous } = await loadDraft(submissionId, version);
    await publishFile(gradingJobId, key, version.revision, previous);
  }
}
