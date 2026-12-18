-- Re-invitations before bound invitations cleared `user_id`, and the backfill
-- skipped rows it could not safely rebind. Turn those into plain invitations so
-- they satisfy the new constraint. They lose their first-joined date, and legacy
-- rows get a `created_at` so they no longer count as previously joined.
UPDATE enrollments
SET
  first_joined_at = NULL,
  created_at = COALESCE(created_at, CURRENT_TIMESTAMP)
WHERE
  status IN ('invited', 'rejected')
  AND user_id IS NULL
  AND (
    first_joined_at IS NOT NULL
    OR created_at IS NULL
  );
