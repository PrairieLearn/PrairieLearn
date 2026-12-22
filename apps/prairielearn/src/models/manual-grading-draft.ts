import { z } from 'zod';

import {
  loadSqlEquiv,
  queryOptionalRow,
  queryOptionalScalar,
  queryScalar,
  runInTransactionAsync,
} from '@prairielearn/postgres';
import { IdSchema } from '@prairielearn/zod';

import {
  type GradingVersion,
  type ManualGradeDraft,
  ManualGradeDraftSchema,
  type ManualGradingState,
} from '../lib/manual-grading-draft.js';

const sql = loadSqlEquiv(import.meta.url);

interface DraftScope {
  submissionId: string;
  assessmentQuestionId: string;
}

function scopeParams(scope: DraftScope) {
  return { submission_id: scope.submissionId, assessment_question_id: scope.assessmentQuestionId };
}

export class ManualGradingConflict extends Error {}

export async function selectManualGradingState(scope: DraftScope): Promise<ManualGradingState> {
  const row = await queryOptionalRow(
    sql.select_state,
    scopeParams(scope),
    z.object({
      grade: ManualGradeDraftSchema.nullable(),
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
}: {
  submissionId: string;
  userId: string;
  baseVersion: string;
  grade: ManualGradeDraft | null;
}) {
  return await queryScalar(
    sql.write_draft,
    {
      submission_id: submissionId,
      user_id: userId,
      base_version: baseVersion,
      grade: grade === null ? null : JSON.stringify(grade),
    },
    z.number(),
  );
}

export async function discardManualGradingDraft({
  expected,
  userId,
  ...scope
}: DraftScope & {
  expected: GradingVersion;
  userId: string;
}) {
  return await runInTransactionAsync(async () => {
    const state = await lockManualGradingDraft(scope, expected);
    const draftRevision = await writeManualGradingDraft({
      submissionId: scope.submissionId,
      userId,
      baseVersion: state.baseVersion,
      grade: null,
    });
    return { draftRevision };
  });
}
