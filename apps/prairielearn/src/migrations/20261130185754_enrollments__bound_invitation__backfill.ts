import { enqueueBatchedMigration } from '@prairielearn/migrations';

/** Requires #16592 to be fully deployed so re-invitations no longer clear user_id. */
export default async function () {
  await enqueueBatchedMigration('20261130185754_enrollments__bound_invitation__backfill');
}
