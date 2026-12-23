-- BLOCK delete_expired_unsaved_submissions
DELETE FROM unsaved_submissions
WHERE
  updated_at < now() - interval '90 days';
