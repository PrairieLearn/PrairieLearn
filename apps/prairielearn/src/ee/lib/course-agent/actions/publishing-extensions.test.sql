-- BLOCK select_extensions
SELECT
  pe.id,
  pe.name,
  pe.end_date,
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
