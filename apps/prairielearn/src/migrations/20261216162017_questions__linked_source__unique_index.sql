-- prairielearn:migrations NO TRANSACTION
-- Omit IF NOT EXISTS so a failed concurrent build cannot leave an invalid index accepted on retry.
-- squawk-ignore prefer-robust-stmts
CREATE UNIQUE INDEX CONCURRENTLY questions_course_id_linked_source_key ON questions (
  course_id,
  linked_source_course_uuid,
  linked_source_question_uuid
)
WHERE
  linked_source_course_uuid IS NOT NULL
  AND deleted_at IS NULL
  AND sync_errors IS NULL;
