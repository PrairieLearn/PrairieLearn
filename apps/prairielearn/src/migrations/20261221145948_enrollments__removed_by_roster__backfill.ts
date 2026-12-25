import { enqueueBatchedMigration } from '@prairielearn/migrations';

/** Requires #16808 to be fully deployed so every status change writes `removed_by_roster`. */
export default async function () {
  await enqueueBatchedMigration('20261221145948_enrollments__removed_by_roster__backfill');
}
