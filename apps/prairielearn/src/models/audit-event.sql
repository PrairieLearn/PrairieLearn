-- BLOCK select_audit_events_by_enrollment_id_table_names
SELECT
  *
FROM
  audit_events
WHERE
  enrollment_id = $enrollment_id
  AND table_name = ANY ($table_names::text[])
ORDER BY
  date DESC;

-- BLOCK select_audit_events_by_subject_user_id_table_names_course_instance_id
SELECT
  *
FROM
  audit_events
WHERE
  subject_user_id = $subject_user_id
  AND table_name = ANY ($table_names::text[])
  AND course_instance_id = $course_instance_id
ORDER BY
  date DESC;

-- BLOCK select_audit_events_by_agent_authn_user_id_table_names_course_instance_id
SELECT
  *
FROM
  audit_events
WHERE
  agent_authn_user_id = $agent_authn_user_id
  AND table_name = ANY ($table_names::text[])
  AND course_instance_id = $course_instance_id
ORDER BY
  date DESC;

-- BLOCK select_audit_events_by_institution_id_table_names
SELECT
  *
FROM
  audit_events
WHERE
  institution_id = $institution_id
  AND table_name = ANY ($table_names::text[])
ORDER BY
  date DESC,
  id DESC;

-- BLOCK insert_audit_events
WITH
  input AS (
    SELECT
      *
    FROM
      jsonb_to_recordset($events::jsonb) AS e (
        ord int,
        action text,
        action_detail text,
        table_name text,
        row_id bigint,
        agent_authn_user_id bigint,
        agent_user_id bigint,
        subject_user_id bigint,
        institution_id bigint,
        course_id bigint,
        course_instance_id bigint,
        enrollment_id bigint,
        team_id bigint,
        assessment_id bigint,
        assessment_instance_id bigint,
        assessment_question_id bigint,
        context jsonb,
        old_row jsonb,
        new_row jsonb
      )
      -- Bound the planner's row estimate (jsonb_to_recordset defaults to 100 rows)
      -- so small batches use PK index lookups instead of hash-joining unused tables.
    LIMIT
      $event_count
  )
INSERT INTO
  audit_events AS ae (
    action,
    action_detail,
    table_name,
    subject_user_id,
    course_instance_id,
    row_id,
    context,
    old_row,
    new_row,
    agent_authn_user_id,
    agent_user_id,
    institution_id,
    course_id,
    enrollment_id,
    assessment_id,
    assessment_instance_id,
    assessment_question_id,
    team_id
  )
SELECT
  i.action::audit_event_action,
  i.action_detail,
  i.table_name,
  i.subject_user_id,
  course_instance.id AS course_instance_id,
  i.row_id,
  coalesce(i.context, '{}'::jsonb),
  i.old_row,
  i.new_row,
  i.agent_authn_user_id,
  i.agent_user_id,
  institution.id AS institution_id,
  course.id AS course_id,
  enrollment.id AS enrollment_id,
  assessment.id AS assessment_id,
  -- We coalesce here since it is possible that assessment_instance.id is null, and i.assessment_instance_id is not null.
  -- There is no foreign key constraint on assessment_instance_id since it can be hard-deleted, and we want to preserve the nonexistent ID for auditing.
  coalesce(assessment_instance.id, i.assessment_instance_id) AS assessment_instance_id,
  assessment_question.id AS assessment_question_id,
  team.id AS team_id
FROM
  input AS i
  LEFT JOIN assessment_instances AS assessment_instance ON (assessment_instance.id = i.assessment_instance_id)
  -- Left-join enrollments so a hard-deleted enrollment resolves to NULL instead
  -- of violating audit_events_enrollment_id_fkey.
  LEFT JOIN enrollments AS enrollment ON (enrollment.id = i.enrollment_id)
  LEFT JOIN teams AS team ON (
    team.id = coalesce(i.team_id, assessment_instance.team_id)
  )
  LEFT JOIN team_configs AS team_config ON (team_config.id = team.team_config_id)
  LEFT JOIN assessment_questions AS assessment_question ON (assessment_question.id = i.assessment_question_id)
  LEFT JOIN assessments AS assessment ON (
    assessment.id = coalesce(
      i.assessment_id,
      assessment_instance.assessment_id,
      assessment_question.assessment_id,
      team_config.assessment_id
    )
  )
  LEFT JOIN course_instances AS course_instance ON (
    course_instance.id = coalesce(
      i.course_instance_id,
      enrollment.course_instance_id,
      team.course_instance_id,
      assessment.course_instance_id
    )
  )
  LEFT JOIN courses AS course ON (
    course.id = coalesce(i.course_id, course_instance.course_id)
  )
  LEFT JOIN institutions AS institution ON (
    institution.id = coalesce(i.institution_id, course.institution_id)
  )
ORDER BY
  i.ord
RETURNING
  ae.*;
