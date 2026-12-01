-- BLOCK check_access_rules_exam_uuid
SELECT
  exam_uuids.value AS uuid,
  (
    EXISTS (
      SELECT
        1
      FROM
        pt_exams
      WHERE
        pt_exams.uuid = exam_uuids.value::uuid
    )
  ) AS uuid_exists
FROM
  JSONB_ARRAY_ELEMENTS_TEXT($exam_uuids) AS exam_uuids;

-- BLOCK get_imported_questions
WITH
  iqi AS (
    SELECT
      *
    FROM
      jsonb_to_recordset($imported_question_info::jsonb) AS (sharing_name text, qid text)
  )
SELECT
  q.qid,
  q.id,
  c.sharing_name,
  q.preferences_schema
FROM
  questions AS q
  JOIN sharing_set_questions AS ssq ON q.id = ssq.question_id
  JOIN sharing_sets AS ss ON ssq.sharing_set_id = ss.id
  JOIN sharing_set_courses AS ssc ON ss.id = ssc.sharing_set_id
  JOIN courses AS c ON c.id = ss.course_id
  JOIN iqi ON (
    iqi.sharing_name = c.sharing_name
    AND iqi.qid = q.qid
  )
WHERE
  ssc.course_id = $course_id
  AND c.example_course IS FALSE
  AND q.deleted_at IS NULL
UNION
SELECT
  q.qid,
  q.id,
  c.sharing_name,
  q.preferences_schema
FROM
  questions AS q
  JOIN courses AS c ON c.id = q.course_id
  JOIN iqi ON (
    iqi.sharing_name = c.sharing_name
    AND iqi.qid = q.qid
  )
WHERE
  q.share_publicly
  AND c.example_course IS FALSE
  AND q.deleted_at IS NULL;

-- BLOCK get_institution_id
SELECT
  institution_id
FROM
  courses
WHERE
  id = $course_id;

-- BLOCK sync_assessment_tools
WITH
  desired_tools AS (
    SELECT
      *
    FROM
      jsonb_to_recordset($tools::jsonb) AS (
        assessment_id bigint,
        zone_id bigint,
        tool text,
        enabled boolean,
        settings jsonb
      )
  ),
  -- Upsert assessment-level tools (assessment_id is set, zone_id is null)
  upserted_assessment AS (
    INSERT INTO
      assessment_tools (assessment_id, tool, enabled, settings)
    SELECT
      assessment_id,
      tool,
      enabled,
      settings
    FROM
      desired_tools
    WHERE
      assessment_id IS NOT NULL
    ON CONFLICT (assessment_id, tool) DO UPDATE
    SET
      enabled = EXCLUDED.enabled,
      settings = EXCLUDED.settings
  ),
  -- Upsert zone-level tools (zone_id is set, assessment_id is null)
  upserted_zone AS (
    INSERT INTO
      assessment_tools (zone_id, tool, enabled, settings)
    SELECT
      zone_id,
      tool,
      enabled,
      settings
    FROM
      desired_tools
    WHERE
      zone_id IS NOT NULL
    ON CONFLICT (zone_id, tool) DO UPDATE
    SET
      enabled = EXCLUDED.enabled,
      settings = EXCLUDED.settings
  )
  -- Delete tools not in the desired set for these assessments and their zones
DELETE FROM assessment_tools
WHERE
  (
    -- Assessment-level tools for these assessments
    (
      assessment_id = ANY ($assessment_ids::bigint[])
      AND (assessment_id, tool) NOT IN (
        SELECT
          assessment_id,
          tool
        FROM
          desired_tools
        WHERE
          assessment_id IS NOT NULL
      )
    )
    OR
    -- Zone-level tools for zones belonging to these assessments
    (
      zone_id IN (
        SELECT
          id
        FROM
          zones
        WHERE
          assessment_id = ANY ($assessment_ids::bigint[])
      )
      AND (zone_id, tool) NOT IN (
        SELECT
          zone_id,
          tool
        FROM
          desired_tools
        WHERE
          zone_id IS NOT NULL
      )
    )
  );

-- BLOCK select_zone_ids
SELECT
  id,
  assessment_id,
  number
FROM
  zones
WHERE
  assessment_id = ANY ($assessment_ids::bigint[])
ORDER BY
  assessment_id,
  number;

-- BLOCK update_assessment_structure_metadata
UPDATE assessments
SET
  title = $title,
  sync_warnings = $warnings
WHERE
  id = $assessment_id
  AND deleted_at IS NULL
RETURNING
  id;

-- BLOCK sync_assessment_structure
SELECT
  sync_assessment_structure ($assessment_id, $course_id, $params, TRUE);

-- BLOCK update_assessment_settings
UPDATE assessments AS a
SET
  type = ($settings::jsonb ->> 'type')::enum_assessment_type,
  title = $settings::jsonb ->> 'title',
  number = $settings::jsonb ->> 'number',
  text = $settings::jsonb ->> 'text',
  show_question_titles = ($settings::jsonb ->> 'show_question_titles')::boolean,
  allow_issue_reporting = ($settings::jsonb ->> 'allow_issue_reporting')::boolean,
  allow_personal_notes = ($settings::jsonb ->> 'allow_personal_notes')::boolean,
  shuffle_questions = ($settings::jsonb ->> 'shuffle_questions')::boolean,
  multiple_instance = ($settings::jsonb ->> 'multiple_instance')::boolean,
  auto_close = ($settings::jsonb ->> 'auto_close')::boolean,
  require_honor_code = ($settings::jsonb ->> 'require_honor_code')::boolean,
  honor_code = $settings::jsonb ->> 'honor_code',
  max_points = ($settings::jsonb ->> 'max_points')::double precision,
  max_bonus_points = ($settings::jsonb ->> 'max_bonus_points')::double precision,
  constant_question_value = ($settings::jsonb ->> 'constant_question_value')::boolean,
  json_allow_real_time_grading = (
    $settings::jsonb ->> 'json_allow_real_time_grading'
  )::boolean,
  json_grade_rate_minutes = ($settings::jsonb ->> 'grade_rate_minutes')::double precision,
  advance_score_perc = ($settings::jsonb ->> 'advance_score_perc')::double precision,
  assessment_set_id = COALESCE($set_id, a.assessment_set_id),
  assessment_module_id = COALESCE($module_id, a.assessment_module_id),
  config = CASE
    WHEN $recovery_metadata::jsonb IS NULL THEN a.config
    ELSE NULL
  END,
  json_comment = CASE
    WHEN $recovery_metadata::jsonb IS NULL THEN a.json_comment
    ELSE $recovery_metadata::jsonb -> 'comment'
  END,
  json_can_view = CASE
    WHEN $recovery_metadata::jsonb IS NULL THEN a.json_can_view
    ELSE ARRAY[]::text[]
  END,
  json_can_submit = CASE
    WHEN $recovery_metadata::jsonb IS NULL THEN a.json_can_submit
    ELSE ARRAY[]::text[]
  END,
  modern_access_control = CASE
    WHEN $recovery_metadata::jsonb IS NULL THEN a.modern_access_control
    ELSE TRUE
  END,
  sync_errors = CASE
    WHEN $recovery_metadata::jsonb IS NULL THEN a.sync_errors
    ELSE NULL
  END,
  sync_warnings = $warnings
WHERE
  a.id = $assessment_id
  AND a.deleted_at IS NULL
RETURNING
  a.id;

-- BLOCK sync_assessment_order
SELECT
  sync_assessment_order ($course_instance_id);

-- BLOCK sync_assessment_groups
SELECT
  sync_assessment_groups ($assessment_id, $course_instance_id, $params);

-- BLOCK update_assessment_sharing
UPDATE assessments
SET
  share_source_publicly = $share_source_publicly
WHERE
  id = $assessment_id;

-- BLOCK migrate_assessment_access
WITH
  deleted_legacy_rules AS (
    DELETE FROM assessment_access_rules
    WHERE
      assessment_id = $assessment_id
  )
UPDATE assessments
SET
  modern_access_control = TRUE
WHERE
  id = $assessment_id;
