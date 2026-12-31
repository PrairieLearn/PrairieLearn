-- BLOCK set_student_authz_leave
UPDATE group_configs
SET
  student_authz_leave = $allowed
WHERE
  assessment_id = $assessment_id
  AND deleted_at IS NULL;
