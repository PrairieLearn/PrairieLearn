-- BLOCK select_staff_context
SELECT
  EXISTS (
    SELECT
      1
    FROM
      administrators
    WHERE
      user_id = $user_id
  ) AS administrator,
  (
    SELECT
      ci.id
    FROM
      course_permissions AS cp
      JOIN course_instance_permissions AS cip ON cip.course_permission_id = cp.id
      JOIN course_instances AS ci ON ci.id = cip.course_instance_id
      AND ci.course_id = cp.course_id
    WHERE
      cp.user_id = $user_id
      AND cp.course_id = $course_id
      AND ci.deleted_at IS NULL
      AND cip.course_instance_role > 'None'
    ORDER BY
      ci.id
    LIMIT
      1
  ) AS instance_id;
