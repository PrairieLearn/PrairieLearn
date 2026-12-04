-- Invited and rejected enrollments may stay bound to a user who joined before,
-- so a re-invitation does not lose the student's identity.
ALTER TABLE enrollments
ADD CONSTRAINT enrollments_user_id_null_only_if_invited_rejected_v2 CHECK (
  CASE
    WHEN status IN ('invited', 'rejected') THEN (
      user_id IS NULL
      OR first_joined_at IS NOT NULL
    )
    ELSE user_id IS NOT NULL
  END
) NOT VALID;
