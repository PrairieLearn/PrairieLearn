import { finalizeBatchedMigration } from '@prairielearn/migrations';

export default async function () {
  await finalizeBatchedMigration('20261130185754_enrollments__bound_invitation__backfill');
}
