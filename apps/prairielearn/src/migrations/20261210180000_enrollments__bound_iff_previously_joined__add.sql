-- An invited or rejected enrollment is bound to a user exactly when the student
-- joined before: `first_joined_at` is set, or the row predates invitations
-- (`created_at IS NULL`). This replaces the one-way rule that only kept
-- never-joined invitations unbound.
ALTER TABLE enrollments
ADD CONSTRAINT enrollments_user_id_null_only_if_invited_rejected_v3 CHECK (
  CASE
    WHEN status IN ('invited', 'rejected') THEN (user_id IS NOT NULL) = (
      first_joined_at IS NOT NULL
      OR created_at IS NULL
    )
    ELSE user_id IS NOT NULL
  END
) NOT VALID;
