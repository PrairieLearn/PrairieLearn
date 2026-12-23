-- BLOCK select_assessment_set_by_id
SELECT
  *
FROM
  assessment_sets
WHERE
  id = $assessment_set_id;

-- BLOCK select_assessment_sets_for_course
SELECT
  aset.*
FROM
  assessment_sets AS aset
WHERE
  aset.course_id = $course_id;

-- BLOCK is_assessment_set_used_by_other_assessments
SELECT
  EXISTS (
    SELECT
      1
    FROM
      assessments AS a
      JOIN course_instances AS ci ON ci.id = a.course_instance_id
    WHERE
      a.assessment_set_id = $assessment_set_id
      AND ci.deleted_at IS NULL
      AND a.deleted_at IS NULL
      AND NOT (a.id = ANY ($assessment_ids::bigint[]))
  );

-- BLOCK delete_unused_assessment_set
DELETE FROM assessment_sets AS aset
WHERE
  aset.id = $assessment_set_id
  AND aset.course_id = $course_id
  AND NOT EXISTS (
    SELECT
      1
    FROM
      assessments AS a
      JOIN course_instances AS ci ON ci.id = a.course_instance_id
    WHERE
      a.assessment_set_id = aset.id
      AND ci.deleted_at IS NULL
      AND a.deleted_at IS NULL
  )
RETURNING
  aset.id;
