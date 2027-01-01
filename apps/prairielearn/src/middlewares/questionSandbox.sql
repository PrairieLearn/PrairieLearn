-- BLOCK select_variant_binding
SELECT
  v.course_id,
  v.course_instance_id,
  v.instance_question_id,
  v.question_id,
  q.course_id AS question_course_id,
  c.institution_id,
  EXISTS (
    SELECT
      1
    FROM
      course_instances AS ci
    WHERE
      ci.id = $course_instance_id
      AND ci.course_id = v.course_id
      AND ci.deleted_at IS NULL
  ) AS course_has_requested_instance,
  EXISTS (
    SELECT
      1
    FROM
      submissions AS s
    WHERE
      s.id = $submission_id
      AND s.variant_id = v.id
  ) AS variant_has_requested_submission
FROM
  variants AS v
  JOIN questions AS q ON (q.id = v.question_id)
  JOIN courses AS c ON (c.id = v.course_id)
WHERE
  v.id = $variant_id;
