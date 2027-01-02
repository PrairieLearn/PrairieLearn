-- BLOCK expire_bootstrap_tokens
UPDATE question_bootstrap_tokens
SET
  expires_at = now() - interval '1 minute';

-- BLOCK update_variant_course
UPDATE variants
SET
  course_id = $course_id
WHERE
  id = $variant_id;

-- BLOCK select_assessment_id
SELECT
  id
FROM
  assessments
WHERE
  tid = 'hw11-variantAccess'
  AND deleted_at IS NULL;
