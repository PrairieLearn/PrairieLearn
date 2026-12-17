-- BLOCK select_group_work_assessment
SELECT
  a.id
FROM
  assessments AS a
  JOIN assessment_sets AS aset ON (aset.id = a.assessment_set_id)
WHERE
  a.course_instance_id = 1
  AND aset.abbreviation = 'HW'
  AND a.team_work IS TRUE;

-- BLOCK set_enrollment_status_by_uid
UPDATE enrollments AS e
SET
  status = $status
FROM
  users AS u
WHERE
  u.id = e.user_id
  AND u.uid = $uid
  AND e.course_instance_id = 1;
