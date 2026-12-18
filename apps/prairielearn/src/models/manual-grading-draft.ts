import { z } from 'zod';

import {
  loadSqlEquiv,
  queryOptionalRow,
  queryOptionalScalar,
  queryRows,
  queryScalar,
  runInTransactionAsync,
} from '@prairielearn/postgres';
import { IdSchema } from '@prairielearn/zod';

import { SubmissionFileAnnotationSchema } from '../lib/db-types.js';
import {
  type GradingVersion,
  type ManualGradeDraft,
  ManualGradeDraftSchema,
  type ManualGradingState,
} from '../lib/manual-grading-draft.js';
import { SubmissionAnnotationKindSchema } from '../lib/submission-files.js';

import { insertAuditEvent } from './audit-event.js';

const sql = loadSqlEquiv(import.meta.url);

interface DraftScope {
  submissionId: string;
  assessmentQuestionId: string;
}

function scopeParams(scope: DraftScope) {
  return { submission_id: scope.submissionId, assessment_question_id: scope.assessmentQuestionId };
}

export class ManualGradingConflict extends Error {}

export async function selectManualGradingState(
  scope: DraftScope,
): Promise<ManualGradingState & { includesFileChanges: boolean }> {
  const row = await queryOptionalRow(
    sql.select_state,
    scopeParams(scope),
    z.object({
      grade: ManualGradeDraftSchema.nullable(),
      includes_file_changes: z.boolean(),
      revision: z.number(),
      current_version: z.string(),
      base_version: z.string().nullable(),
      published: z.boolean(),
      is_latest: z.boolean(),
    }),
  );
  if (!row?.is_latest) {
    throw new ManualGradingConflict(
      'The submission changed. Reload the grading page to review the latest submission.',
    );
  }
  return {
    grade: row.grade,
    includesFileChanges: row.includes_file_changes,
    revision: row.revision,
    baseVersion: row.current_version,
    published: row.published,
    stale: row.grade !== null && row.base_version !== row.current_version,
  };
}

// Serialize all changes, including the first edit before a draft row exists.
// Read the version in a separate statement after waiting for a competing writer.
export async function lockManualGradingDraft(scope: DraftScope, expected: GradingVersion) {
  const id = await queryOptionalScalar(sql.lock_submission, scopeParams(scope), IdSchema);
  if (!id) throw new ManualGradingConflict('The submission is no longer available.');
  const state = await selectManualGradingState(scope);
  if (state.revision !== expected.revision || state.baseVersion !== expected.baseVersion) {
    throw new ManualGradingConflict(
      'The draft, grade, or rubric changed. Reload to review the changes before continuing.',
    );
  }
  return state;
}

/** Call after lockManualGradingDraft in the same transaction. */
export async function writeManualGradingDraft({
  submissionId,
  userId,
  baseVersion,
  grade,
  includesFileChanges = false,
}: {
  submissionId: string;
  userId: string;
  baseVersion: string;
  grade: ManualGradeDraft | null;
  includesFileChanges?: boolean;
}) {
  return await queryScalar(
    sql.write_draft,
    {
      submission_id: submissionId,
      user_id: userId,
      base_version: baseVersion,
      grade: grade === null ? null : JSON.stringify({ ...grade, includesFileChanges }),
    },
    z.number(),
  );
}

export async function discardManualGradingDraft({
  expected,
  userId,
  authnUserId,
  canAnnotate,
  ...scope
}: DraftScope & {
  expected: GradingVersion;
  userId: string;
  authnUserId: string;
  canAnnotate: boolean;
}) {
  return await runInTransactionAsync(async () => {
    const state = await lockManualGradingDraft(scope, expected);
    if (state.includesFileChanges && !canAnnotate) {
      throw new ManualGradingConflict(
        'Enable file annotations to review these changes before discarding.',
      );
    }
    const files = state.includesFileChanges
      ? await queryRows(
          sql.restore_file_annotations,
          {
            submission_id: scope.submissionId,
            user_id: userId,
            supported_kinds: SubmissionAnnotationKindSchema.options,
          },
          SubmissionFileAnnotationSchema.pick({
            id: true,
            file_name: true,
            kind: true,
            source_sha256: true,
            revision: true,
          }).extend({ published_revision_id: IdSchema.nullable() }),
        )
      : [];
    for (const { id, revision, published_revision_id, ...file } of files) {
      const key = { submission_id: scope.submissionId, ...file };
      await insertAuditEvent({
        tableName: 'submission_file_annotations',
        action: 'update',
        actionDetail: 'document',
        rowId: id,
        agentUserId: userId,
        agentAuthnUserId: authnUserId,
        assessmentQuestionId: scope.assessmentQuestionId,
        oldRow: { ...key, revision: revision - 1 },
        newRow: { ...key, revision },
        context: {
          submission_id: scope.submissionId,
          file_name: file.file_name,
          discarded: true,
          published_revision_id,
        },
      });
    }

    const draftRevision = await writeManualGradingDraft({
      submissionId: scope.submissionId,
      userId,
      baseVersion: state.baseVersion,
      grade: null,
    });
    return { draftRevision };
  });
}
