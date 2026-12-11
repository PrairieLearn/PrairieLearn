import {
  loadSqlEquiv,
  queryOptionalRow,
  queryOptionalScalar,
  queryRow,
  queryScalar,
} from '@prairielearn/postgres';
import { IdSchema } from '@prairielearn/zod';

import { SubmissionSchema } from '../lib/db-types.js';

import { lockVariant } from './variant.js';

const sql = loadSqlEquiv(import.meta.url);

/**
 * Locks the variant or assessment question associated with the given submission
 * ID. This is used to ensure that no other process can modify related data
 * while the current process is working with it. It assumes that the caller is
 * already within a transaction.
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

export async function selectOptionalSubmissionIdByGracePeriodSaveUuid(params: {
  assessment_instance_id: string;
  variant_id: string;
  auth_user_id: string;
  grace_period_save_uuid: string;
}) {
  return await queryOptionalScalar(
    sql.select_submission_id_by_grace_period_save_uuid,
    params,
    IdSchema,
  );
}

export async function selectOptionalLatestSubmissionRawAnswer({
  variant_id,
}: {
  variant_id: string;
}) {
  return await queryOptionalRow(
    sql.select_latest_submission_raw_answer,
    { variant_id },
    SubmissionSchema.pick({ id: true, raw_submitted_answer: true }),
  );
}

export async function selectOptionalLatestSubmissionId({ variant_id }: { variant_id: string }) {
  return await queryScalar(sql.select_latest_submission_id, { variant_id }, IdSchema.nullable());
}
