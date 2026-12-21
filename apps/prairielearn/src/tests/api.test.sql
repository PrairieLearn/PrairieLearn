-- BLOCK insert_assessment_access_rules
INSERT INTO
  assessment_access_rules (assessment_id, number, uids)
VALUES
  ($assessment_id, 1, NULL),
  ($assessment_id, 2, ARRAY['student@example.com']);

-- BLOCK insert_course_instance_access_rules
INSERT INTO
  course_instance_access_rules (course_instance_id, number, uids)
VALUES
  ($course_instance_id, 1, NULL),
  (
    $course_instance_id,
    2,
    ARRAY['student@example.com']
  );
