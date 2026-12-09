import { z } from 'zod';

import { execute, loadSqlEquiv, queryScalar } from '@prairielearn/postgres';

import type { UnsavedSubmission } from '../lib/db-types.js';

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

export async function hasUnsavedSubmission({
  instance_question_id,
  user_id,
  variant_id,
}: {
  instance_question_id: string;
  user_id: string;
  variant_id: string;
}): Promise<boolean> {
  return await queryScalar(
    sql.has_unsaved_submission,
    { instance_question_id, user_id, variant_id },
    z.boolean(),
  );
}
