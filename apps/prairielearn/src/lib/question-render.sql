-- BLOCK select_issues
SELECT
  i.assessment_id,
  i.authn_user_id,
  i.course_caused,
  (
    CASE
      WHEN $load_course_data THEN i.course_data
    END
  ) AS course_data,
  i.course_id,
  i.course_instance_id,
  i.date,
  i.id,
  i.instance_question_id,
  i.instructor_message,
  i.manually_reported,
  i.open,
  i.question_id,
  i.student_message,
  (
    CASE
      WHEN $load_system_data THEN i.system_data
    END
  ) AS system_data,
  i.user_id,
  i.variant_id,
  u.uid AS user_uid,
  u.name AS user_name,
  u.email AS user_email
FROM
  issues AS i
  LEFT JOIN users AS u ON (u.id = i.user_id)
WHERE
  i.variant_id = $variant_id
  AND i.course_caused
ORDER BY
  i.date;

-- BLOCK select_basic_submissions
SELECT
  -- This includes every `submissions` column EXCEPT for jsonb columns.
  -- Those can be quite large in size, so we'll only load them for specific
  -- submissions in the `select_detailed_submissions` query below.
  s.auth_user_id,
  s.broken,
  s.client_fingerprint_id,
  s.correct,
  s.credit,
  s.date,
  s.duration,
  s.gradable,
  s.graded_at,
  s.grading_requested_at,
  s.id,
  s.is_ai_graded,
  s.mode,
  s.override_score,
  s.recovered_from_date,
  s.recovered_from_user_id,
  s.score,
  s.v2_score,
  s.variant_id,
  s.manual_rubric_grading_id,
  s.modified_at,
  -- Each submission's panel shows its manual feedback, even when the rest of
  -- `feedback` isn't loaded.
  s.feedback ->> 'manual' AS feedback_manual,
  to_jsonb(gj) AS grading_job,
  u.uid AS user_uid,
  recovered_by.uid AS recovered_by_uid
FROM
  submissions AS s
  JOIN variants AS v ON (v.id = s.variant_id)
  LEFT JOIN LATERAL (
    -- Only the columns needed to display grading job status and timing.
    -- Columns like `feedback` can be very large for external grading jobs.
    SELECT
      id,
      grading_method,
      grading_requested_at,
      grading_submitted_at,
      grading_received_at,
      grading_started_at,
      grading_finished_at,
      graded_at,
      grading_request_canceled_at
    FROM
      grading_jobs
    WHERE
      submission_id = s.id
      AND grading_method NOT IN ('Manual', 'AI')
    ORDER BY
      date DESC,
      id DESC
    LIMIT
      1
  ) AS gj ON TRUE
  LEFT JOIN users AS u ON (
    u.id = coalesce(s.recovered_from_user_id, s.auth_user_id)
  )
  LEFT JOIN users AS recovered_by ON (
    s.recovered_from_user_id IS NOT NULL
    AND recovered_by.id = s.auth_user_id
  )
WHERE
  v.id = $variant_id
ORDER BY
  s.date DESC;

-- BLOCK select_detailed_submissions
SELECT
  -- This includes ONLY the jsonb columns from `submissions`, plus the ID.
  s.id,
  s.feedback,
  s.format_errors,
  s.params,
  s.partial_scores,
  s.raw_submitted_answer,
  s.submitted_answer,
  s.true_answer
FROM
  submissions AS s
WHERE
  s.id = ANY ($submission_ids::bigint[]);

-- BLOCK select_submission_info
WITH
  next_iq AS (
    SELECT
      iq.id AS current_id,
      (lead(iq.id) OVER w) AS id,
      (lead(qo.question_access_mode) OVER w) AS question_access_mode
    FROM
      instance_questions AS iq
      JOIN assessment_instances AS ai ON (ai.id = iq.assessment_instance_id)
      JOIN question_order (ai.id) AS qo ON (qo.instance_question_id = iq.id)
    WHERE
      -- need all of these rows to join on question_order
      ai.id IN (
        SELECT
          iqsub.assessment_instance_id
        FROM
          submissions AS s
          JOIN variants AS v ON (v.id = s.variant_id)
          JOIN instance_questions AS iqsub ON (iqsub.id = v.instance_question_id)
        WHERE
          s.id = $unsafe_submission_id
      )
    WINDOW
      w AS (
        ORDER BY
          qo.row_order
      )
  ),
  last_grading_job AS (
    -- Only the columns needed to display grading job status and timing.
    -- Columns like `feedback` can be very large for external grading jobs.
    SELECT
      gj.id,
      gj.grading_method,
      gj.grading_requested_at,
      gj.grading_submitted_at,
      gj.grading_received_at,
      gj.grading_started_at,
      gj.grading_finished_at,
      gj.graded_at,
      gj.grading_request_canceled_at
    FROM
      grading_jobs AS gj
    WHERE
      gj.submission_id = $unsafe_submission_id
      -- TODO: exclude AI grading jobs here too?
      AND grading_method != 'Manual'
    ORDER BY
      gj.date DESC,
      gj.id DESC
    LIMIT
      1
  )
SELECT
  to_jsonb(lgj) AS grading_job,
  to_jsonb(s) AS submission,
  s.feedback ->> 'manual' AS feedback_manual,
  qo.question_number,
  qo.question_access_mode,
  jsonb_build_object(
    'id',
    next_iq.id,
    'question_access_mode',
    next_iq.question_access_mode
  ) AS next_instance_question,
  to_jsonb(aq) AS assessment_question,
  to_jsonb(ai) AS assessment_instance,
  to_jsonb(a) AS assessment,
  to_jsonb(aset) AS assessment_set,
  to_jsonb(ci) AS course_instance,
  to_jsonb(c) AS variant_course,
  to_jsonb(qc) AS question_course,
  u.uid AS user_uid,
  recovered_by.uid AS recovered_by_uid,
  (
    SELECT
      count(*)
    FROM
      submissions AS s2
    WHERE
      s2.variant_id = s.variant_id
      AND s2.date < s.date
  ) + 1 AS submission_index,
  (
    SELECT
      count(*)
    FROM
      submissions AS s2
    WHERE
      s2.variant_id = s.variant_id
  ) AS submission_count,
  to_jsonb(gc) AS group_config
FROM
  submissions AS s
  JOIN variants AS v ON (v.id = s.variant_id)
  LEFT JOIN last_grading_job AS lgj ON (TRUE)
  LEFT JOIN instance_questions AS iq ON (iq.id = v.instance_question_id)
  JOIN questions AS q ON (q.id = v.question_id)
  LEFT JOIN assessment_questions AS aq ON (iq.assessment_question_id = aq.id)
  LEFT JOIN assessment_instances AS ai ON (ai.id = iq.assessment_instance_id)
  LEFT JOIN assessments AS a ON (a.id = ai.assessment_id)
  LEFT JOIN assessment_sets AS aset ON (aset.id = a.assessment_set_id)
  LEFT JOIN course_instances AS ci ON (ci.id = v.course_instance_id)
  JOIN courses AS c ON (c.id = v.course_id)
  JOIN courses AS qc ON (qc.id = q.course_id)
  LEFT JOIN next_iq ON (next_iq.current_id = iq.id)
  LEFT JOIN users AS u ON (
    u.id = coalesce(s.recovered_from_user_id, s.auth_user_id)
  )
  LEFT JOIN users AS recovered_by ON (
    s.recovered_from_user_id IS NOT NULL
    AND recovered_by.id = s.auth_user_id
  )
  LEFT JOIN question_order (ai.id) AS qo ON (qo.instance_question_id = iq.id)
  LEFT JOIN group_configs AS gc ON (
    gc.assessment_id = a.id
    AND gc.deleted_at IS NULL
  )
WHERE
  s.id = $unsafe_submission_id
  AND q.id = $question_id
  AND (
    $instance_question_id::bigint IS NULL
    OR iq.id = $instance_question_id::bigint
  )
  AND v.id = $variant_id;

-- BLOCK select_is_shared
SELECT
  EXISTS (
    SELECT
      *
    FROM
      sharing_set_questions
    WHERE
      question_id = $question_id
  )
  OR EXISTS (
    SELECT
      *
    FROM
      questions
    WHERE
      id = $question_id
      AND share_publicly
  );
