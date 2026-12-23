-- BLOCK select_assessment_question_by_qid
SELECT
  aq.*
FROM
  assessment_questions AS aq
  JOIN questions AS q ON q.id = aq.question_id
WHERE
  aq.assessment_id = $assessment_id
  AND q.qid = $qid;

-- BLOCK insert_assessment_instance_for_user
INSERT INTO
  assessment_instances (assessment_id, user_id, number, open)
VALUES
  ($assessment_id, $user_id, 1, TRUE)
RETURNING
  id;

-- BLOCK insert_assessment_instance_for_group
INSERT INTO
  assessment_instances (assessment_id, group_id, number, open)
VALUES
  ($assessment_id, $group_id, 1, TRUE)
RETURNING
  id;

-- BLOCK insert_instance_question
INSERT INTO
  instance_questions (
    assessment_instance_id,
    assessment_question_id,
    status,
    assigned_grader,
    last_grader
  )
VALUES
  (
    $assessment_instance_id,
    $assessment_question_id,
    'complete',
    $assigned_grader::bigint,
    $last_grader::bigint
  )
RETURNING
  id;

-- BLOCK insert_group
WITH
  config AS (
    SELECT
      id
    FROM
      group_configs
    WHERE
      assessment_id = $assessment_id
    LIMIT
      1
  ),
  new_group AS (
    INSERT INTO
      groups (course_instance_id, group_config_id, name)
    SELECT
      $course_instance_id,
      config.id,
      $name
    FROM
      config
    RETURNING
      id,
      group_config_id
  ),
  add_users AS (
    INSERT INTO
      group_users (group_id, group_config_id, user_id)
    SELECT
      ng.id,
      ng.group_config_id,
      unnest($member_user_ids::bigint[])
    FROM
      new_group AS ng
  )
SELECT
  id
FROM
  new_group;

-- BLOCK insert_ai_grading_metadata
INSERT INTO
  ai_grading_jobs (
    grading_job_id,
    course_id,
    course_instance_id,
    model,
    prompt,
    completion,
    prompt_tokens,
    completion_tokens
  )
SELECT
  $grading_job_id,
  ci.course_id,
  ci.id,
  $model,
  '[]'::jsonb,
  '{}'::jsonb,
  0,
  0
FROM
  course_instances AS ci
WHERE
  ci.id = $course_instance_id;
