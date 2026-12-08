-- BLOCK select_issues_by_ids_in_course
SELECT
  i.id
FROM
  issues AS i
WHERE
  i.course_id = $course_id
  AND i.course_caused
  AND i.id = ANY ($issue_ids::bigint[])
ORDER BY
  i.id;

-- BLOCK update_issues_open
WITH
  matching_issues AS (
    SELECT
      i.id,
      i.open
    FROM
      issues AS i
    WHERE
      i.course_id = $course_id
      AND i.course_caused
      AND i.id = ANY ($issue_ids::bigint[])
  ),
  updated_issues AS (
    UPDATE issues AS i
    SET
      open = $open
    FROM
      matching_issues AS mi
    WHERE
      i.id = mi.id
      AND i.open IS DISTINCT FROM $open
    RETURNING
      i.id,
      mi.open AS old_open,
      i.open AS new_open
  ),
  inserted_audit_logs AS (
    INSERT INTO
      audit_logs (
        authn_user_id,
        course_id,
        table_name,
        column_name,
        row_id,
        action,
        parameters,
        old_state,
        new_state
      )
    SELECT
      $authn_user_id,
      $course_id,
      'issues',
      'open',
      i.id,
      'update',
      jsonb_build_object('open', $open),
      jsonb_build_object('open', i.old_open),
      jsonb_build_object('open', i.new_open)
    FROM
      updated_issues AS i
  )
SELECT
  (
    SELECT
      COUNT(*)::integer
    FROM
      matching_issues
  ) AS matched_count,
  (
    SELECT
      COUNT(*)::integer
    FROM
      updated_issues
  ) AS updated_count;
