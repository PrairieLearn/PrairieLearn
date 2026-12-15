CREATE TABLE course_question_links (
  course_id bigint NOT NULL REFERENCES courses (id) ON UPDATE CASCADE ON DELETE CASCADE,
  question_id bigint NOT NULL REFERENCES questions (id) ON UPDATE CASCADE ON DELETE CASCADE,
  PRIMARY KEY (course_id, question_id)
);

CREATE INDEX course_question_links_question_id_idx ON course_question_links (question_id);
