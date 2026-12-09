-- Invited and rejected enrollments may stay bound to a user who joined before,
-- so a re-invitation does not lose the student's identity.
--
-- Pre-invitation historical enrollments have `created_at IS NULL` and were not
-- backfilled with `first_joined_at`, matching the exemption in
-- `first_joined_at_not_null_if_joined_and_created_at_not_null`. Every such row
-- already joined, so allowing `created_at IS NULL` here lets those legacy
-- enrollments be re-invited (and rejected) without violating this constraint,
-- while still blocking never-joined invitations (`created_at IS NOT NULL` and
-- `first_joined_at IS NULL`) from carrying a `user_id`.
ALTER TABLE enrollments
ADD CONSTRAINT enrollments_user_id_null_only_if_invited_rejected_v2 CHECK (
  CASE
    WHEN status IN ('invited', 'rejected') THEN (
      user_id IS NULL
      OR first_joined_at IS NOT NULL
      OR created_at IS NULL
    )
    ELSE user_id IS NOT NULL
  END
) NOT VALID;
