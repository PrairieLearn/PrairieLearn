-- Each block returns exactly the columns of its dataset's schema in datasets.ts, limited to the course
-- in $course_id. query.ts wraps a block as a subquery to select, filter, sort, and limit its rows,
-- so joins should follow indexed paths down from course_instances. Keep each block a plain join,
-- without DISTINCT, GROUP BY, window functions, or LIMIT, so that Postgres flattens the wrapper and
-- reads only the selected columns. A block whose rows are course content but carry some student
-- data, such as who reported an issue, can use $readable_course_instance_ids (the IDs of the course
-- instances where the user can view student data; cast it with ::bigint[]) to hide that data elsewhere.
-- BLOCK select_course_instances_by_course_id
SELECT
  ci.id,
  ci.short_name,
  ci.long_name,
  ci.display_timezone,
  ci.publishing_start_date,
  ci.publishing_end_date
FROM
  course_instances AS ci
WHERE
  ci.course_id = $course_id
  AND ci.deleted_at IS NULL;

-- BLOCK select_assessments_by_course_id
SELECT
  a.id,
  a.course_instance_id,
  ci.short_name AS course_instance_short_name,
  a.short_name,
  a.title,
  aset.abbreviation || a.number AS label,
  aset.name AS set_name,
  a.number,
  a.type,
  a.max_points,
  a.max_bonus_points,
  a.multiple_instance,
  a.group_work
FROM
  course_instances AS ci
  JOIN assessments AS a ON (a.course_instance_id = ci.id)
  LEFT JOIN assessment_sets AS aset ON (aset.id = a.assessment_set_id)
WHERE
  ci.course_id = $course_id
  AND ci.deleted_at IS NULL
  AND a.deleted_at IS NULL;

-- BLOCK select_questions_by_course_id
SELECT
  q.id,
  q.qid,
  q.title,
  top.name AS topic,
  q.grading_method,
  q.single_variant,
  q.draft
FROM
  questions AS q
  LEFT JOIN topics AS top ON (top.id = q.topic_id)
WHERE
  q.course_id = $course_id
  AND q.deleted_at IS NULL;

-- BLOCK select_assessment_questions_by_course_id
SELECT
  aq.id,
  a.course_instance_id,
  ci.short_name AS course_instance_short_name,
  aq.assessment_id,
  a.short_name AS assessment_short_name,
  aq.question_id,
  q.qid,
  aq.number,
  aq.max_points,
  aq.max_auto_points,
  aq.max_manual_points,
  aq.mean_question_score,
  aq.discrimination
FROM
  course_instances AS ci
  JOIN assessments AS a ON (a.course_instance_id = ci.id)
  JOIN assessment_questions AS aq ON (aq.assessment_id = a.id)
  -- A left join on its primary key, so Postgres skips it unless qid is selected or filtered.
  LEFT JOIN questions AS q ON (q.id = aq.question_id)
WHERE
  ci.course_id = $course_id
  AND ci.deleted_at IS NULL
  AND a.deleted_at IS NULL
  AND aq.deleted_at IS NULL;

-- BLOCK select_assessment_instances_by_course_id
SELECT
  ai.id,
  a.course_instance_id,
  ci.short_name AS course_instance_short_name,
  ai.assessment_id,
  a.short_name AS assessment_short_name,
  ai.user_id,
  ai.group_id,
  ai.number,
  ai.mode,
  ai.open,
  ai.date AS started_at,
  ai.date_limit,
  ai.closed_at,
  EXTRACT(
    EPOCH
    FROM
      ai.duration
  )::double precision AS duration,
  ai.points,
  ai.max_points,
  ai.score_perc,
  ai.include_in_statistics
FROM
  course_instances AS ci
  JOIN assessments AS a ON (a.course_instance_id = ci.id)
  JOIN assessment_instances AS ai ON (ai.assessment_id = a.id)
  -- Plain LEFT JOIN (rather than EXISTS) so Postgres flattens the wrapper query; always filters soft-deleted group attempts.
  LEFT JOIN groups AS g ON (
    g.id = ai.group_id
    AND g.deleted_at IS NULL
  )
WHERE
  ci.course_id = $course_id
  AND ci.deleted_at IS NULL
  AND a.deleted_at IS NULL
  AND (
    ai.group_id IS NULL
    OR g.id IS NOT NULL
  );

-- BLOCK select_instance_questions_by_course_id
SELECT
  iq.id,
  a.course_instance_id,
  ci.short_name AS course_instance_short_name,
  a.id AS assessment_id,
  a.short_name AS assessment_short_name,
  iq.assessment_instance_id,
  ai.include_in_statistics,
  iq.assessment_question_id,
  aq.question_id,
  q.qid,
  iq.status,
  iq.points,
  iq.auto_points,
  iq.manual_points,
  iq.score_perc,
  iq.highest_submission_score,
  iq.requires_manual_grading,
  EXTRACT(
    EPOCH
    FROM
      iq.duration
  )::double precision AS duration,
  iq.created_at
FROM
  course_instances AS ci
  JOIN assessments AS a ON (a.course_instance_id = ci.id)
  JOIN assessment_instances AS ai ON (ai.assessment_id = a.id)
  -- Plain LEFT JOIN (rather than EXISTS) so Postgres flattens the wrapper query; always filters soft-deleted group attempts.
  LEFT JOIN groups AS g ON (
    g.id = ai.group_id
    AND g.deleted_at IS NULL
  )
  JOIN instance_questions AS iq ON (iq.assessment_instance_id = ai.id)
  JOIN assessment_questions AS aq ON (aq.id = iq.assessment_question_id)
  -- A left join on its primary key, so Postgres skips it unless qid is selected or filtered.
  LEFT JOIN questions AS q ON (q.id = aq.question_id)
WHERE
  ci.course_id = $course_id
  AND ci.deleted_at IS NULL
  AND a.deleted_at IS NULL
  AND (
    ai.group_id IS NULL
    OR g.id IS NOT NULL
  );

-- BLOCK select_variants_by_course_id
SELECT
  v.id,
  a.course_instance_id,
  ci.short_name AS course_instance_short_name,
  a.id AS assessment_id,
  a.short_name AS assessment_short_name,
  v.instance_question_id,
  v.question_id,
  q.qid,
  v.user_id,
  v.group_id,
  v.number,
  v.date AS created_at,
  v.open,
  v.broken_at IS NOT NULL AS broken,
  v.params,
  v.true_answer
FROM
  course_instances AS ci
  JOIN assessments AS a ON (a.course_instance_id = ci.id)
  JOIN assessment_instances AS ai ON (ai.assessment_id = a.id)
  -- Plain LEFT JOIN (rather than EXISTS) so Postgres flattens the wrapper query; always filters soft-deleted group attempts.
  LEFT JOIN groups AS g ON (
    g.id = ai.group_id
    AND g.deleted_at IS NULL
  )
  JOIN instance_questions AS iq ON (iq.assessment_instance_id = ai.id)
  JOIN variants AS v ON (v.instance_question_id = iq.id)
  -- A left join on its primary key, so Postgres skips it unless qid is selected or filtered.
  LEFT JOIN questions AS q ON (q.id = v.question_id)
WHERE
  ci.course_id = $course_id
  AND ci.deleted_at IS NULL
  AND a.deleted_at IS NULL
  AND (
    ai.group_id IS NULL
    OR g.id IS NOT NULL
  );

-- BLOCK select_submissions_by_course_id
SELECT
  s.id,
  a.course_instance_id,
  ci.short_name AS course_instance_short_name,
  a.id AS assessment_id,
  a.short_name AS assessment_short_name,
  ai.id AS assessment_instance_id,
  iq.id AS instance_question_id,
  v.question_id,
  q.qid,
  s.variant_id,
  v.user_id,
  v.group_id,
  s.auth_user_id AS submitted_by_user_id,
  s.date AS submitted_at,
  s.mode,
  s.gradable,
  s.broken,
  s.graded_at,
  s.score,
  s.correct,
  s.override_score IS NOT NULL AS overridden,
  s.credit,
  -- Uploaded files are base64 file contents, which can be many megabytes.
  s.submitted_answer - '_files' AS submitted_answer,
  s.format_errors,
  s.partial_scores,
  s.feedback
FROM
  course_instances AS ci
  JOIN assessments AS a ON (a.course_instance_id = ci.id)
  JOIN assessment_instances AS ai ON (ai.assessment_id = a.id)
  -- Plain LEFT JOIN (rather than EXISTS) so Postgres flattens the wrapper query; always filters soft-deleted group attempts.
  LEFT JOIN groups AS g ON (
    g.id = ai.group_id
    AND g.deleted_at IS NULL
  )
  JOIN instance_questions AS iq ON (iq.assessment_instance_id = ai.id)
  JOIN variants AS v ON (v.instance_question_id = iq.id)
  JOIN submissions AS s ON (s.variant_id = v.id)
  -- A left join on its primary key, so Postgres skips it unless qid is selected or filtered.
  LEFT JOIN questions AS q ON (q.id = v.question_id)
WHERE
  ci.course_id = $course_id
  AND ci.deleted_at IS NULL
  AND a.deleted_at IS NULL
  AND (
    ai.group_id IS NULL
    OR g.id IS NOT NULL
  );

-- BLOCK select_issues_by_course_id
SELECT
  i.id,
  i.course_instance_id,
  ci.short_name AS course_instance_short_name,
  i.assessment_id,
  a.short_name AS assessment_short_name,
  i.question_id,
  q.qid,
  -- As on the Issues page, who reported an issue, and what they were working on, show only in
  -- course instances where the user can view student data.
  CASE
    WHEN i.course_instance_id = ANY ($readable_course_instance_ids::bigint[]) THEN i.instance_question_id
  END AS instance_question_id,
  CASE
    WHEN i.course_instance_id = ANY ($readable_course_instance_ids::bigint[]) THEN i.variant_id
  END AS variant_id,
  CASE
    WHEN i.course_instance_id = ANY ($readable_course_instance_ids::bigint[]) THEN i.user_id
  END AS user_id,
  i.date AS reported_at,
  i.open IS TRUE AS open,
  i.manually_reported IS TRUE AS manually_reported,
  i.student_message,
  i.instructor_message,
  i.system_data -> 'courseErrData' ->> 'outputBoth' AS console_output
FROM
  issues AS i
  -- Left joins on primary keys, so Postgres skips each unless its column is selected or filtered.
  LEFT JOIN course_instances AS ci ON (ci.id = i.course_instance_id)
  LEFT JOIN assessments AS a ON (a.id = i.assessment_id)
  LEFT JOIN questions AS q ON (q.id = i.question_id)
WHERE
  i.course_id = $course_id
  -- Issues caused by PrairieLearn itself are not the course's to resolve.
  AND i.course_caused;

-- BLOCK select_course_staff_by_course_id
SELECT
  u.id AS user_id,
  u.name,
  u.uid,
  u.uin,
  u.email,
  COALESCE(cp.course_role, 'None') AS course_role,
  roles.viewer AS student_data_viewer_course_instance_short_names,
  roles.editor AS student_data_editor_course_instance_short_names
FROM
  course_permissions AS cp
  JOIN users AS u ON (u.id = cp.user_id)
  CROSS JOIN LATERAL (
    SELECT
      COALESCE(
        array_agg(
          ci.short_name
          ORDER BY
            ci.short_name
        ) FILTER (
          WHERE
            cip.course_instance_role = 'Student Data Viewer'
        ),
        '{}'
      ) AS viewer,
      COALESCE(
        array_agg(
          ci.short_name
          ORDER BY
            ci.short_name
        ) FILTER (
          WHERE
            cip.course_instance_role = 'Student Data Editor'
        ),
        '{}'
      ) AS editor
    FROM
      course_instance_permissions AS cip
      JOIN course_instances AS ci ON (ci.id = cip.course_instance_id)
    WHERE
      cip.course_permission_id = cp.id
      AND ci.course_id = cp.course_id
      AND ci.deleted_at IS NULL
  ) AS roles
WHERE
  cp.course_id = $course_id;

-- BLOCK select_students_by_course_id
SELECT
  e.id AS enrollment_id,
  ci.id AS course_instance_id,
  ci.short_name AS course_instance_short_name,
  e.user_id,
  coalesce(u.name, e.pending_name) AS name,
  coalesce(u.uid, e.pending_uid) AS uid,
  coalesce(u.uin, e.pending_uin) AS uin,
  coalesce(u.email, e.pending_email) AS email,
  e.status,
  e.first_joined_at
FROM
  course_instances AS ci
  JOIN enrollments AS e ON (e.course_instance_id = ci.id)
  LEFT JOIN users AS u ON (u.id = e.user_id)
WHERE
  ci.course_id = $course_id
  AND ci.deleted_at IS NULL
  -- As in PrairieLearn's student counts, staff are not students. An invitation has no user yet.
  AND (
    e.user_id IS NULL
    OR NOT users_is_instructor_in_course_instance (e.user_id, ci.id)
  );

-- BLOCK select_student_label_members_by_course_id
SELECT
  ci.id AS course_instance_id,
  ci.short_name AS course_instance_short_name,
  sl.name AS label_name,
  e.id AS enrollment_id,
  e.user_id
FROM
  course_instances AS ci
  JOIN student_labels AS sl ON (sl.course_instance_id = ci.id)
  JOIN student_label_enrollments AS sle ON (sle.student_label_id = sl.id)
  JOIN enrollments AS e ON (e.id = sle.enrollment_id)
WHERE
  ci.course_id = $course_id
  AND ci.deleted_at IS NULL;

-- BLOCK select_publishing_extension_members_by_course_id
SELECT
  pe.id AS extension_id,
  ci.id AS course_instance_id,
  ci.short_name AS course_instance_short_name,
  pe.name AS extension_name,
  pe.end_date,
  e.id AS enrollment_id,
  e.user_id
FROM
  course_instances AS ci
  JOIN course_instance_publishing_extensions AS pe ON (pe.course_instance_id = ci.id)
  JOIN course_instance_publishing_extension_enrollments AS pee ON (
    pee.course_instance_publishing_extension_id = pe.id
  )
  JOIN enrollments AS e ON (e.id = pee.enrollment_id)
WHERE
  ci.course_id = $course_id
  AND ci.deleted_at IS NULL;

-- BLOCK select_groups_by_course_id
SELECT
  g.id,
  a.course_instance_id,
  ci.short_name AS course_instance_short_name,
  a.id AS assessment_id,
  a.short_name AS assessment_short_name,
  g.name,
  ARRAY(
    SELECT
      gu.user_id
    FROM
      group_users AS gu
    WHERE
      gu.group_id = g.id
    ORDER BY
      gu.user_id
  ) AS user_ids
FROM
  course_instances AS ci
  JOIN assessments AS a ON (a.course_instance_id = ci.id)
  JOIN group_configs AS gc ON (gc.assessment_id = a.id)
  JOIN groups AS g ON (g.group_config_id = gc.id)
WHERE
  ci.course_id = $course_id
  AND ci.deleted_at IS NULL
  AND a.deleted_at IS NULL
  AND gc.deleted_at IS NULL
  AND g.deleted_at IS NULL;
