-- BLOCK select_assessment_instance_by_id
SELECT
  *
FROM
  assessment_instances
WHERE
  id = $assessment_instance_id;

-- BLOCK select_assessment_has_instances
SELECT
  EXISTS (
    SELECT
      1
    FROM
      assessment_instances
    WHERE
      assessment_id = $assessment_id
  );

-- BLOCK insert_group_assessment_instance
INSERT INTO
  assessment_instances (auth_user_id, assessment_id, group_id, number)
VALUES
  ($authn_user_id, $assessment_id, $group_id, 1)
RETURNING
  *;

-- BLOCK update_assessment_instances_time_limit
WITH
  prev AS (
    SELECT
      ai.id,
      ai.open AS was_open
    FROM
      assessment_instances AS ai
    WHERE
      ai.assessment_id = $assessment_id
      AND (
        $assessment_instance_ids::bigint[] IS NULL
        OR ai.id = ANY ($assessment_instance_ids::bigint[])
      )
      AND (
        ai.open
        OR $reopen_closed
      )
      AND (
        ai.date_limit IS NOT NULL
        OR $base_time != 'date_limit'
      )
    ORDER BY
      ai.id
    FOR UPDATE
  ),
  results AS (
    UPDATE assessment_instances AS ai
    SET
      open = TRUE,
      auto_close = FALSE,
      date_limit = CASE
        WHEN $base_time = 'null' THEN NULL
        WHEN $base_time = 'exact_date' THEN $exact_date
        ELSE GREATEST(
          current_timestamp,
          (
            CASE
              WHEN $base_time = 'start_date' THEN ai.date
              WHEN $base_time = 'current_date' THEN current_timestamp
              ELSE ai.date_limit
            END
          ) + make_interval(mins => $time_add)
        )
      END,
      modified_at = now()
    FROM
      prev
    WHERE
      ai.id = prev.id
    RETURNING
      ai.open,
      ai.id AS assessment_instance_id,
      ai.date_limit,
      prev.was_open
  ),
  logged AS (
    INSERT INTO
      assessment_state_logs AS asl (
        open,
        assessment_instance_id,
        date_limit,
        auth_user_id
      ) (
        SELECT
          TRUE,
          results.assessment_instance_id,
          results.date_limit,
          $authn_user_id
        FROM
          results
      )
  )
SELECT
  COUNT(*)::integer AS updated_count,
  COUNT(*) FILTER (
    WHERE
      NOT was_open
  )::integer AS reopened_count
FROM
  results;

-- BLOCK select_assessment_instances_by_ids_for_assessment
SELECT
  ai.*
FROM
  assessment_instances AS ai
  LEFT JOIN groups AS g ON (
    g.id = ai.group_id
    AND g.deleted_at IS NULL
  )
WHERE
  ai.assessment_id = $assessment_id
  AND ai.id = ANY ($assessment_instance_ids::bigint[])
  AND (
    ai.group_id IS NULL
    OR g.id IS NOT NULL
  )
ORDER BY
  ai.id;
