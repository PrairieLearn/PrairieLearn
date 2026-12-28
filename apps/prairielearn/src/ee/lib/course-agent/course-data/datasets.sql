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
  a.tid,
  a.title,
  aset.abbreviation || a.number AS label,
  aset.name AS set_name,
  a.number,
  a.type,
  a.max_points,
  a.max_bonus_points,
  a.multiple_instance,
  a.team_work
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
  a.tid AS assessment_tid,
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
  a.tid AS assessment_tid,
  ai.user_id,
  ai.team_id,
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
  -- Plain LEFT JOIN (rather than EXISTS) so Postgres flattens the wrapper query; always filters soft-deleted team attempts.
  LEFT JOIN teams AS t ON (
    t.id = ai.team_id
    AND t.deleted_at IS NULL
  )
WHERE
  ci.course_id = $course_id
  AND ci.deleted_at IS NULL
  AND a.deleted_at IS NULL
  AND (
    ai.team_id IS NULL
    OR t.id IS NOT NULL
  );

-- BLOCK select_instance_questions_by_course_id
SELECT
  iq.id,
  a.course_instance_id,
  ci.short_name AS course_instance_short_name,
  a.id AS assessment_id,
  a.tid AS assessment_tid,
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
  -- Plain LEFT JOIN (rather than EXISTS) so Postgres flattens the wrapper query; always filters soft-deleted team attempts.
  LEFT JOIN teams AS t ON (
    t.id = ai.team_id
    AND t.deleted_at IS NULL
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
    ai.team_id IS NULL
    OR t.id IS NOT NULL
  );

-- BLOCK select_variants_by_course_id
SELECT
  v.id,
  a.course_instance_id,
  ci.short_name AS course_instance_short_name,
  a.id AS assessment_id,
  a.tid AS assessment_tid,
  v.instance_question_id,
  v.question_id,
  q.qid,
  v.user_id,
  v.team_id,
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
  -- Plain LEFT JOIN (rather than EXISTS) so Postgres flattens the wrapper query; always filters soft-deleted team attempts.
  LEFT JOIN teams AS t ON (
    t.id = ai.team_id
    AND t.deleted_at IS NULL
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
    ai.team_id IS NULL
    OR t.id IS NOT NULL
  );

-- BLOCK select_submissions_by_course_id
SELECT
  s.id,
  a.course_instance_id,
  ci.short_name AS course_instance_short_name,
  a.id AS assessment_id,
  a.tid AS assessment_tid,
  ai.id AS assessment_instance_id,
  iq.id AS instance_question_id,
  v.question_id,
  q.qid,
  s.variant_id,
  v.user_id,
  v.team_id,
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
  s.feedback,
  rg.adjust_points AS rubric_adjust_points
FROM
  course_instances AS ci
  JOIN assessments AS a ON (a.course_instance_id = ci.id)
  JOIN assessment_instances AS ai ON (ai.assessment_id = a.id)
  -- Plain LEFT JOIN (rather than EXISTS) so Postgres flattens the wrapper query; always filters soft-deleted team attempts.
  LEFT JOIN teams AS t ON (
    t.id = ai.team_id
    AND t.deleted_at IS NULL
  )
  JOIN instance_questions AS iq ON (iq.assessment_instance_id = ai.id)
  JOIN variants AS v ON (v.instance_question_id = iq.id)
  JOIN submissions AS s ON (s.variant_id = v.id)
  -- Left joins on primary keys, so Postgres skips them unless their columns are selected or filtered.
  LEFT JOIN questions AS q ON (q.id = v.question_id)
  LEFT JOIN rubric_gradings AS rg ON (rg.id = s.manual_rubric_grading_id)
WHERE
  ci.course_id = $course_id
  AND ci.deleted_at IS NULL
  AND a.deleted_at IS NULL
  AND (
    ai.team_id IS NULL
    OR t.id IS NOT NULL
  );

-- BLOCK select_rubrics_by_course_id
SELECT
  r.id,
  a.course_instance_id,
  ci.short_name AS course_instance_short_name,
  aq.assessment_id,
  a.tid AS assessment_tid,
  aq.id AS assessment_question_id,
  aq.question_id,
  q.qid,
  r.starting_points,
  r.min_points,
  r.max_extra_points,
  r.replace_auto_points,
  r.grader_guidelines
FROM
  course_instances AS ci
  JOIN assessments AS a ON (a.course_instance_id = ci.id)
  JOIN assessment_questions AS aq ON (aq.assessment_id = a.id)
  JOIN rubrics AS r ON (r.id = aq.manual_rubric_id)
  LEFT JOIN questions AS q ON (q.id = aq.question_id)
WHERE
  ci.course_id = $course_id
  AND ci.deleted_at IS NULL
  AND a.deleted_at IS NULL
  AND aq.deleted_at IS NULL
  AND r.deleted_at IS NULL;

-- BLOCK select_rubric_items_by_course_id
SELECT
  ri.id,
  r.id AS rubric_id,
  a.course_instance_id,
  ci.short_name AS course_instance_short_name,
  aq.assessment_id,
  a.tid AS assessment_tid,
  aq.id AS assessment_question_id,
  aq.question_id,
  q.qid,
  ri.number,
  ri.points,
  ri.description,
  NULLIF(ri.explanation, '') AS explanation,
  NULLIF(ri.grader_note, '') AS grader_note,
  ri.always_show_to_students
FROM
  course_instances AS ci
  JOIN assessments AS a ON (a.course_instance_id = ci.id)
  JOIN assessment_questions AS aq ON (aq.assessment_id = a.id)
  JOIN rubrics AS r ON (r.id = aq.manual_rubric_id)
  JOIN rubric_items AS ri ON (ri.rubric_id = r.id)
  LEFT JOIN questions AS q ON (q.id = aq.question_id)
WHERE
  ci.course_id = $course_id
  AND ci.deleted_at IS NULL
  AND a.deleted_at IS NULL
  AND aq.deleted_at IS NULL
  AND r.deleted_at IS NULL
  AND ri.deleted_at IS NULL;

-- BLOCK select_submission_rubric_items_by_course_id
SELECT
  s.id AS submission_id,
  iq.id AS instance_question_id,
  a.course_instance_id,
  ci.short_name AS course_instance_short_name,
  a.id AS assessment_id,
  a.tid AS assessment_tid,
  iq.assessment_question_id,
  v.question_id,
  q.qid,
  rgi.rubric_item_id,
  rgi.points,
  rgi.description
FROM
  course_instances AS ci
  JOIN assessments AS a ON (a.course_instance_id = ci.id)
  JOIN assessment_instances AS ai ON (ai.assessment_id = a.id)
  LEFT JOIN teams AS t ON (
    t.id = ai.team_id
    AND t.deleted_at IS NULL
  )
  JOIN instance_questions AS iq ON (iq.assessment_instance_id = ai.id)
  JOIN variants AS v ON (v.instance_question_id = iq.id)
  JOIN submissions AS s ON (s.variant_id = v.id)
  JOIN rubric_gradings AS rg ON (rg.id = s.manual_rubric_grading_id)
  JOIN rubric_grading_items AS rgi ON (rgi.rubric_grading_id = rg.id)
  LEFT JOIN questions AS q ON (q.id = v.question_id)
WHERE
  ci.course_id = $course_id
  AND ci.deleted_at IS NULL
  AND a.deleted_at IS NULL
  AND (
    ai.team_id IS NULL
    OR t.id IS NOT NULL
  );

-- BLOCK select_issues_by_course_id
SELECT
  i.id,
  i.course_instance_id,
  ci.short_name AS course_instance_short_name,
  i.assessment_id,
  a.tid AS assessment_tid,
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

-- BLOCK select_teams_by_course_id
SELECT
  t.id,
  a.course_instance_id,
  ci.short_name AS course_instance_short_name,
  a.id AS assessment_id,
  a.tid AS assessment_tid,
  t.name,
  ARRAY(
    SELECT
      tu.user_id
    FROM
      team_users AS tu
    WHERE
      tu.team_id = t.id
    ORDER BY
      tu.user_id
  ) AS user_ids
FROM
  course_instances AS ci
  JOIN assessments AS a ON (a.course_instance_id = ci.id)
  JOIN team_configs AS tc ON (tc.assessment_id = a.id)
  JOIN teams AS t ON (t.team_config_id = tc.id)
WHERE
  ci.course_id = $course_id
  AND ci.deleted_at IS NULL
  AND a.deleted_at IS NULL
  AND tc.deleted_at IS NULL
  AND t.deleted_at IS NULL;
