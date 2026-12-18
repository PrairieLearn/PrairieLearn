-- prairielearn:migrations NO TRANSACTION
-- squawk-ignore prefer-robust-stmts
CREATE INDEX CONCURRENTLY questions_linked_source_question_id_idx ON questions (linked_source_question_id)
WHERE
  linked_source_question_id IS NOT NULL;
