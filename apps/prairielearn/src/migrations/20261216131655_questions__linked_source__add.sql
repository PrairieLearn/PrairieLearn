ALTER TABLE questions
ADD COLUMN linked_source_course_uuid uuid,
ADD COLUMN linked_source_question_uuid uuid,
ADD COLUMN linked_source_question_id bigint,
ADD CONSTRAINT questions_linked_source_check CHECK (
  (
    linked_source_course_uuid IS NULL
    AND linked_source_question_uuid IS NULL
    AND linked_source_question_id IS NULL
  )
  OR (
    linked_source_course_uuid IS NOT NULL
    AND linked_source_question_uuid IS NOT NULL
    AND linked_source_question_id IS DISTINCT FROM id
  )
) NOT VALID,
ADD CONSTRAINT questions_linked_source_question_id_fkey FOREIGN KEY (linked_source_question_id) REFERENCES questions (id) ON UPDATE CASCADE ON DELETE SET NULL NOT VALID;
