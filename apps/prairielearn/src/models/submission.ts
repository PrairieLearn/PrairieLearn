import { loadSqlEquiv, queryOptionalRow, queryRow, queryScalar } from '@prairielearn/postgres';
import { IdSchema } from '@prairielearn/zod';

import { SubmissionSchema } from '../lib/db-types.js';

import { lockVariant } from './variant.js';

const sql = loadSqlEquiv(import.meta.url);

/**
 * Locks the submission's assessment instance, or its variant for preview submissions.
 * This serializes grading results with saves on any variant of the same assessment
 * instance. The caller must already be within a transaction.
 */
export async function lockSubmission({ submission_id }: { submission_id: string }) {
  const variant_id = await queryScalar(
    sql.select_submission_variant_id,
    { submission_id },
    IdSchema,
  );
  await lockVariant({ variant_id });
}

export async function selectSubmissionById({ submission_id }: { submission_id: string }) {
  return await queryRow(sql.select_submission, { submission_id }, SubmissionSchema);
}

export async function selectOptionalSubmissionById({ submission_id }: { submission_id: string }) {
  return await queryOptionalRow(sql.select_submission, { submission_id }, SubmissionSchema);
}
