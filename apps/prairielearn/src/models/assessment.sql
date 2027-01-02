-- BLOCK lock_assessment_row
SELECT
  id
FROM
  assessments
WHERE
  id = $assessment_id
FOR NO KEY UPDATE;

-- BLOCK invalidate_statistics_for_course_instance
UPDATE assessments AS a
SET
  statistics_last_updated_at = now() - interval '100 years'
WHERE
  a.course_instance_id = $course_instance_id
  AND EXISTS (
    SELECT
      1
    FROM
      assessment_instances AS ai
    WHERE
      ai.assessment_id = a.id
  )
  -- This intentionally avoids locking assessments without instances or whose statistics are
  -- already stale. A concurrent statistics refresh can therefore race with an enrollment change,
  -- but we accept that narrow race to avoid locking every assessment for every enrollment changed
  -- by a large roster sync.
  AND NOT EXISTS (
    SELECT
      1
    FROM
      assessment_instances AS ai
    WHERE
      ai.assessment_id = a.id
      AND ai.modified_at > a.statistics_last_updated_at - interval '1 minute'
  );

-- BLOCK select_assessment_by_id
SELECT
  *
FROM
  assessments
WHERE
  id = $assessment_id;

-- BLOCK select_assessment_by_short_name
SELECT
  *
FROM
  assessments
WHERE
  short_name = $short_name
  AND course_instance_id = $course_instance_id
  AND deleted_at IS NULL;

-- BLOCK select_assessment_by_path
SELECT
  a.id,
  a.sync_errors
FROM
  assessments AS a
  JOIN course_instances AS ci ON (ci.id = a.course_instance_id)
WHERE
  ci.course_id = $course_id
  AND ci.short_name = $course_instance_short_name
  AND ci.deleted_at IS NULL
  AND a.short_name = $assessment_short_name
  AND a.deleted_at IS NULL;

-- BLOCK select_assessment_by_uuid
SELECT
  *
FROM
  assessments
WHERE
  uuid = $uuid
  AND course_instance_id = $course_instance_id
  AND deleted_at IS NULL;

-- BLOCK assessment_identity_conflicts_for_sync
SELECT
  EXISTS (
    SELECT
      1
    FROM
      assessments
    WHERE
      course_instance_id = $course_instance_id
      AND (
        (
          short_name = $short_name
          AND deleted_at IS NULL
        )
        OR (
          uuid = $uuid
          AND id IS DISTINCT FROM $previous_assessment_id::bigint
        )
        OR (
          uuid IS NULL
          AND deleted_at IS NULL
        )
      )
  );

-- BLOCK select_assessment_info_for_job
SELECT
  aset.abbreviation || a.number AS assessment_label,
  ci.id AS course_instance_id,
  c.id AS course_id
FROM
  assessments AS a
  JOIN assessment_sets AS aset ON (aset.id = a.assessment_set_id)
  JOIN course_instances AS ci ON (ci.id = a.course_instance_id)
  JOIN courses AS c ON (c.id = ci.course_id)
WHERE
  a.id = $assessment_id;

-- BLOCK select_zone_id_for_instance_question
SELECT
  z.id
FROM
  instance_questions AS iq
  JOIN assessment_questions AS aq ON aq.id = iq.assessment_question_id
  LEFT JOIN alternative_pools AS ap ON ap.id = aq.alternative_pool_id
  LEFT JOIN zones AS z ON z.id = ap.zone_id
WHERE
  iq.id = $instance_question_id;

-- BLOCK select_assessment_tools
SELECT
  *
FROM
  assessment_tools
WHERE
  zone_id = $zone_id
  OR assessment_id = $assessment_id;

-- BLOCK select_assessments_for_course_instance
WITH
  issue_count AS (
    SELECT
      a.id AS assessment_id,
      count(*) AS open_issue_count
    FROM
      assessments AS a
      JOIN issues AS i ON (i.assessment_id = a.id)
    WHERE
      a.course_instance_id = $course_instance_id
      AND i.course_caused
      AND i.open
    GROUP BY
      a.id
  ),
  manual_grading_count AS (
    SELECT
      aq.assessment_id,
      count(*) AS ungraded_manual_grading_submission_count
    FROM
      assessments AS a
      JOIN assessment_questions AS aq ON (aq.assessment_id = a.id)
      JOIN instance_questions AS iq ON (iq.assessment_question_id = aq.id)
    WHERE
      a.course_instance_id = $course_instance_id
      AND a.deleted_at IS NULL
      AND aq.deleted_at IS NULL
      AND iq.requires_manual_grading
      AND iq.status != 'unanswered'
    GROUP BY
      aq.assessment_id
  )
SELECT
  a.*,
  EXISTS (
    SELECT
      1
    FROM
      assessment_instances AS ai
    WHERE
      ai.assessment_id = a.id
      AND ai.modified_at > a.statistics_last_updated_at - interval '1 minute'
  ) AS needs_statistics_update,
  (aset.abbreviation || a.number) AS label,
  aset.name,
  to_jsonb(aset) AS assessment_set,
  to_jsonb(am) AS assessment_module,
  (
    LAG(
      CASE
        WHEN ci.assessments_group_by = 'Set' THEN aset.id
        ELSE am.id
      END
    ) OVER (
      PARTITION BY
        (
          CASE
            WHEN ci.assessments_group_by = 'Set' THEN aset.id
            ELSE am.id
          END
        )
      ORDER BY
        aset.number,
        a.order_by,
        a.id
    ) IS NULL
  ) AS start_new_assessment_group,
  coalesce(ic.open_issue_count, 0) AS open_issue_count,
  coalesce(mgc.ungraded_manual_grading_submission_count, 0) AS ungraded_manual_grading_submission_count
FROM
  assessments AS a
  JOIN course_instances AS ci ON (ci.id = a.course_instance_id)
  LEFT JOIN assessment_sets AS aset ON (aset.id = a.assessment_set_id)
  LEFT JOIN issue_count AS ic ON (ic.assessment_id = a.id)
  LEFT JOIN manual_grading_count AS mgc ON (mgc.assessment_id = a.id)
  LEFT JOIN assessment_modules AS am ON (am.id = a.assessment_module_id)
WHERE
  ci.id = $course_instance_id
  AND a.deleted_at IS NULL
ORDER BY
  (
    CASE
      WHEN ci.assessments_group_by = 'Module' THEN am.number
    END
  ),
  (
    CASE
      WHEN ci.assessments_group_by = 'Module' THEN am.id
    END
  ),
  aset.number,
  a.order_by,
  a.id;

-- BLOCK select_zone_tool_overrides
SELECT
  z.number AS zone_number,
  at.tool,
  at.enabled,
  at.settings
FROM
  assessment_tools AS at
  JOIN zones AS z ON (at.zone_id = z.id)
WHERE
  z.assessment_id = $assessment_id;

-- BLOCK select_assessment_in_course
SELECT
  to_jsonb(a.*) AS assessment,
  to_jsonb(ci.*) AS course_instance
FROM
  assessments AS a
  JOIN course_instances AS ci ON (ci.id = a.course_instance_id)
WHERE
  a.id = $assessment_id
  AND ci.course_id = $course_id
  AND a.deleted_at IS NULL
  AND ci.deleted_at IS NULL;

-- BLOCK select_dependent_assessments_for_sync
SELECT
  to_jsonb(a.*) AS assessment,
  to_jsonb(ci.*) AS course_instance
FROM
  assessments AS a
  JOIN course_instances AS ci ON (ci.id = a.course_instance_id)
WHERE
  ci.course_id = $course_id
  AND ci.deleted_at IS NULL
  AND a.deleted_at IS NULL
  AND NULLIF(a.sync_errors, '') IS NULL
  AND (
    NOT $only_source_public::boolean
    OR a.share_source_publicly
  )
  AND EXISTS (
    SELECT
      1
    FROM
      assessment_questions AS aq
    WHERE
      aq.assessment_id = a.id
      AND aq.question_id = ANY ($question_ids::bigint[])
      AND aq.deleted_at IS NULL
  );

-- BLOCK select_assessments_referencing_questions
SELECT DISTINCT
  a.id AS assessment_id,
  (
    NULLIF(a.sync_errors, '') IS NOT NULL
    OR NULLIF(a.sync_warnings, '') IS NOT NULL
  ) AS has_sync_diagnostics,
  aset.abbreviation || a.number AS assessment_label,
  aset.color AS assessment_color,
  aset.abbreviation AS assessment_set_abbreviation,
  aset.name AS assessment_set_name,
  a.number AS assessment_number,
  ci.id AS course_instance_id,
  ci.short_name AS course_instance_short_name,
  a.short_name AS assessment_short_name
FROM
  assessment_questions AS aq
  JOIN assessments AS a ON (a.id = aq.assessment_id)
  JOIN assessment_sets AS aset ON (aset.id = a.assessment_set_id)
  JOIN course_instances AS ci ON (ci.id = a.course_instance_id)
WHERE
  aq.question_id = ANY ($question_ids::bigint[])
  AND ci.course_id = $course_id
  AND a.short_name IS NOT NULL
  AND aq.deleted_at IS NULL
  AND a.deleted_at IS NULL
  AND ci.deleted_at IS NULL;

-- BLOCK select_assessment_referenced_question_counts
SELECT
  aq.assessment_id,
  count(DISTINCT aq.question_id)::bigint AS referenced_count
FROM
  assessment_questions AS aq
  JOIN assessments AS a ON (a.id = aq.assessment_id)
WHERE
  a.course_instance_id = $course_instance_id
  AND aq.question_id = ANY ($question_ids::bigint[])
  AND aq.deleted_at IS NULL
  AND a.deleted_at IS NULL
GROUP BY
  aq.assessment_id;

-- BLOCK select_assessment_zone_points_range
WITH
  -- For each alternative pool, rank questions by max_points (best and worst).
  -- When number_choose is set, only a subset of questions is selected.
  alt_pool_questions AS (
    SELECT
      ap.id AS ap_id,
      ap.zone_id,
      ap.number_choose,
      aq.max_points,
      row_number() OVER (
        PARTITION BY
          ap.id
        ORDER BY
          aq.max_points DESC
      ) AS rank_desc,
      row_number() OVER (
        PARTITION BY
          ap.id
        ORDER BY
          aq.max_points ASC
      ) AS rank_asc
    FROM
      alternative_pools AS ap
      JOIN assessment_questions AS aq ON (aq.alternative_pool_id = ap.id)
    WHERE
      ap.zone_id IN (
        SELECT
          id
        FROM
          zones
        WHERE
          assessment_id = $assessment_id
      )
      AND aq.deleted_at IS NULL
  ),
  -- Sum the best-case and worst-case points per alternative pool.
  alt_pool_totals AS (
    SELECT
      ap_id,
      zone_id,
      sum(max_points) FILTER (
        WHERE
          number_choose IS NULL
          OR rank_desc <= number_choose
      ) AS max_points,
      sum(max_points) FILTER (
        WHERE
          number_choose IS NULL
          OR rank_asc <= number_choose
      ) AS min_points
    FROM
      alt_pool_questions
    GROUP BY
      ap_id,
      zone_id
  ),
  -- Within each zone, rank alternative pool totals for best_questions / number_choose.
  zone_blocks AS (
    SELECT
      apt.zone_id,
      apt.max_points,
      apt.min_points,
      z.best_questions,
      z.number_choose AS zone_number_choose,
      z.max_points AS zone_max_points,
      row_number() OVER (
        PARTITION BY
          apt.zone_id
        ORDER BY
          apt.max_points DESC
      ) AS rank_best,
      row_number() OVER (
        PARTITION BY
          apt.zone_id
        ORDER BY
          apt.min_points ASC
      ) AS rank_worst
    FROM
      alt_pool_totals AS apt
      JOIN zones AS z ON (z.id = apt.zone_id)
  ),
  -- Compute per-zone best-case and worst-case totals.
  zone_totals AS (
    SELECT
      zone_id,
      zone_max_points,
      sum(max_points) FILTER (
        WHERE
          coalesce(best_questions, zone_number_choose) IS NULL
          OR rank_best <= coalesce(best_questions, zone_number_choose)
      ) AS zone_max,
      sum(min_points) FILTER (
        WHERE
          coalesce(best_questions, zone_number_choose) IS NULL
          OR rank_worst <= coalesce(best_questions, zone_number_choose)
      ) AS zone_min
    FROM
      zone_blocks
    GROUP BY
      zone_id,
      zone_max_points
  )
SELECT
  coalesce(
    sum(
      CASE
        WHEN zone_max_points IS NOT NULL THEN LEAST(zone_max, zone_max_points)
        ELSE zone_max
      END
    ),
    0
  ) AS max_total,
  coalesce(
    sum(
      CASE
        WHEN zone_max_points IS NOT NULL THEN LEAST(zone_min, zone_max_points)
        ELSE zone_min
      END
    ),
    0
  ) AS min_total
FROM
  zone_totals;

-- BLOCK has_errored_ancestor_assessment
SELECT
  EXISTS (
    SELECT
      1
    FROM
      assessments AS a
    WHERE
      a.course_instance_id = $course_instance_id
      AND a.deleted_at IS NULL
      AND NULLIF(a.sync_errors, '') IS NOT NULL
      AND starts_with($short_name, a.short_name || '/')
  );

-- BLOCK select_assessment_paths_with_sync_errors
SELECT
  a.id AS assessment_id,
  ci.short_name AS course_instance_short_name,
  a.short_name AS assessment_short_name,
  a.sync_errors
FROM
  assessments AS a
  JOIN course_instances AS ci ON ci.id = a.course_instance_id
WHERE
  ci.course_id = $course_id
  AND a.deleted_at IS NULL
  AND ci.deleted_at IS NULL
  AND a.short_name IS NOT NULL
  AND ci.short_name IS NOT NULL
  AND NULLIF(a.sync_errors, '') IS NOT NULL;

-- BLOCK has_other_errored_assessments
SELECT
  EXISTS (
    SELECT
      1
    FROM
      assessments AS a
      JOIN course_instances AS ci ON ci.id = a.course_instance_id
    WHERE
      ci.course_id = $course_id
      AND ci.deleted_at IS NULL
      AND a.deleted_at IS NULL
      AND NULLIF(a.sync_errors, '') IS NOT NULL
      AND NOT (a.id = ANY ($assessment_ids::bigint[]))
  );
