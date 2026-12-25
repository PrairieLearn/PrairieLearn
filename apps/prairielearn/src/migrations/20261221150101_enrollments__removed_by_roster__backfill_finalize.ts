import { finalizeBatchedMigration } from '@prairielearn/migrations';

export default async function () {
  await finalizeBatchedMigration('20261221145948_enrollments__removed_by_roster__backfill');
}
