-- BLOCK insert_preview_variant
INSERT INTO
  variants (
    question_id,
    course_id,
    authn_user_id,
    user_id,
    variant_seed,
    params,
    true_answer,
    options
  )
SELECT
  q.id,
  q.course_id,
  $user_id AS authn_user_id,
  $user_id,
  'seed',
  '{}',
  '{}',
  '{}'
FROM
  questions AS q
WHERE
  q.course_id = 1
  AND q.qid = 'addNumbers'
RETURNING
  id;

-- BLOCK select_issues
SELECT
  i.student_message,
  i.manually_reported,
  i.user_id
FROM
  issues AS i
WHERE
  i.variant_id = $variant_id;

-- BLOCK select_extensions
SELECT
  pe.id,
  pe.name,
  array_agg(
    pee.enrollment_id
    ORDER BY
      pee.enrollment_id
  ) FILTER (
    WHERE
      pee.enrollment_id IS NOT NULL
  ) AS enrollment_ids
FROM
  course_instance_publishing_extensions AS pe
  LEFT JOIN course_instance_publishing_extension_enrollments AS pee ON (
    pee.course_instance_publishing_extension_id = pe.id
  )
WHERE
  pe.course_instance_id = $course_instance_id
GROUP BY
  pe.id
ORDER BY
  pe.id;

-- BLOCK select_attempt
SELECT
  ai.open,
  ai.date_limit
FROM
  assessment_instances AS ai
WHERE
  ai.id = $assessment_instance_id;

-- BLOCK close_attempt
UPDATE assessment_instances
SET
  open = FALSE
WHERE
  id = $assessment_instance_id;
