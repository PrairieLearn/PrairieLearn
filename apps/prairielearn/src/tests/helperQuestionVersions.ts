import { z } from 'zod';

import { execute, loadSqlEquiv, queryRows, queryScalar } from '@prairielearn/postgres';

import { QuestionVersionSchema, QuestionVersionSettingSchema } from '../lib/db-types.js';

const sql = loadSqlEquiv(import.meta.url);

export async function selectQuestionVersions(questionId: string) {
  return await queryRows(
    sql.select_versions,
    { question_id: questionId },
    z.object({
      question_version: QuestionVersionSchema,
      settings: QuestionVersionSettingSchema.nullable(),
      created_at: z.string(),
      before_date: z.string(),
      superseded_at: z.string().nullable(),
    }),
  );
}

export async function selectChunkCreationDate(chunkId: string) {
  return await queryScalar(sql.select_chunk_creation_date, { chunk_id: chunkId }, z.string());
}

export async function deleteQuestionVersionSettings(questionVersionId: string) {
  await execute(sql.delete_settings, { question_version_id: questionVersionId });
}
