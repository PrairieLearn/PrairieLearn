import { z } from 'zod';

import { execute, loadSqlEquiv, queryOptionalRow } from '@prairielearn/postgres';

import { type UnsavedSubmission, UnsavedSubmissionSchema } from '../lib/db-types.js';

const sql = loadSqlEquiv(import.meta.url);

export async function upsertUnsavedSubmission({
  variant_id,
  instance_question_id,
  user_id,
  credit,
  raw_submitted_answer,
  uuid,
}: {
  variant_id: string;
  instance_question_id: string;
  user_id: string;
  credit: number | null;
  raw_submitted_answer: UnsavedSubmission['raw_submitted_answer'];
  uuid: string;
}): Promise<boolean> {
  const rowCount = await execute(sql.upsert_unsaved_submission, {
    variant_id,
    instance_question_id,
    user_id,
    credit,
    raw_submitted_answer,
    uuid,
  });
  return rowCount > 0;
}

export async function deleteUnsavedSubmission({
  instance_question_id,
  user_id,
  uuid,
}: {
  instance_question_id: string;
  user_id: string;
  uuid: string;
}) {
  await execute(sql.delete_unsaved_submission, { instance_question_id, user_id, uuid });
}

export async function selectOptionalUnsavedSubmission({
  instance_question_id,
  user_id,
  variant_id,
}: {
  instance_question_id: string;
  user_id: string;
  variant_id: string;
}): Promise<(UnsavedSubmission & { revision: string }) | null> {
  return await queryOptionalRow(
    sql.select_optional_unsaved_submission,
    { instance_question_id, user_id, variant_id },
    UnsavedSubmissionSchema.extend({ revision: z.string() }),
  );
}

export async function selectOptionalUnsavedSubmissionMetadata({
  instance_question_id,
  user_id,
  variant_id,
}: {
  instance_question_id: string;
  user_id: string;
  variant_id: string;
}): Promise<{ updated_at: Date; revision: string } | null> {
  return await queryOptionalRow(
    sql.select_optional_unsaved_submission_metadata,
    { instance_question_id, user_id, variant_id },
    UnsavedSubmissionSchema.pick({ updated_at: true }).extend({ revision: z.string() }),
  );
}

export async function deleteUnsavedSubmissionRevision({
  instance_question_id,
  user_id,
  variant_id,
  revision,
}: {
  instance_question_id: string;
  user_id: string;
  variant_id: string;
  revision: string;
}): Promise<boolean> {
  return (
    (await execute(sql.delete_unsaved_submission_revision, {
      instance_question_id,
      user_id,
      variant_id,
      revision,
    })) > 0
  );
}
