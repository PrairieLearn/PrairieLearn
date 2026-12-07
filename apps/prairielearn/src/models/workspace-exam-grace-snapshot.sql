-- BLOCK insert_snapshots
WITH
  registered_sources AS (
    INSERT INTO
      workspace_exam_grace_sources (
        workspace_id,
        workspace_version,
        user_id,
        assessment_instance_id,
        reservation_id
      )
    SELECT DISTINCT
      w.id,
      w.version,
      $user_id::bigint,
      $assessment_instance_id::bigint,
      $reservation_id::bigint
    FROM
      variants v
      JOIN workspaces w ON w.id = v.workspace_id
      JOIN instance_questions iq ON iq.id = v.instance_question_id
      JOIN assessment_questions aq ON aq.id = iq.assessment_question_id
      JOIN questions q ON q.id = aq.question_id
    WHERE
      iq.assessment_instance_id = $assessment_instance_id
      AND iq.open
      AND v.open
      AND v.broken_at IS NULL
      AND q.deleted_at IS NULL
      AND q.workspace_image IS NOT NULL
      AND cardinality(q.workspace_graded_files) > 0
    ON CONFLICT (workspace_id, workspace_version, user_id) DO UPDATE
    SET
      assessment_instance_id = EXCLUDED.assessment_instance_id,
      reservation_id = EXCLUDED.reservation_id
    RETURNING
      workspace_id,
      workspace_version
  )
INSERT INTO
  workspace_exam_grace_snapshots (workspace_id, workspace_version, deadline)
SELECT DISTINCT
  s.workspace_id,
  s.workspace_version,
  date_trunc('milliseconds', $deadline::timestamptz, 'UTC')
FROM
  registered_sources s
  JOIN workspaces w ON w.id = s.workspace_id
WHERE
  -- A request issued before expiry can finish registering after the workspace was reset.
  w.reset_at IS NULL
  OR w.reset_at <= $deadline
ON CONFLICT (workspace_id, workspace_version, deadline) DO NOTHING;

-- BLOCK reconcile_snapshots
WITH
  current_deadlines AS (
    SELECT DISTINCT
      s.workspace_id,
      s.workspace_version,
      w.reset_at,
      -- Match the precision used by JavaScript dates and snapshot archive names.
      date_trunc(
        'milliseconds',
        LEAST(ai.date_limit, r.access_end),
        'UTC'
      ) AS deadline
    FROM
      workspace_exam_grace_sources s
      JOIN workspaces w ON w.id = s.workspace_id
      AND w.version = s.workspace_version
      JOIN assessment_instances ai ON ai.id = s.assessment_instance_id
      JOIN assessments a ON a.id = ai.assessment_id
      JOIN course_instances ci ON ci.id = a.course_instance_id
      JOIN courses c ON c.id = ci.course_id
      JOIN variants v ON v.workspace_id = w.id
      JOIN instance_questions iq ON iq.id = v.instance_question_id
      AND iq.assessment_instance_id = ai.id
      JOIN questions q ON q.id = v.question_id
      LEFT JOIN pt_reservations r ON r.id = s.reservation_id
      LEFT JOIN pt_enrollments pe ON pe.id = r.enrollment_id
    WHERE
      ai.open
      AND a.deleted_at IS NULL
      AND ci.deleted_at IS NULL
      AND c.deleted_at IS NULL
      AND iq.open
      AND v.open
      AND v.broken_at IS NULL
      AND q.deleted_at IS NULL
      AND q.workspace_image IS NOT NULL
      AND cardinality(q.workspace_graded_files) > 0
      AND (
        s.reservation_id IS NULL
        OR (
          pe.user_id = s.user_id
          AND r.access_start IS NOT NULL
          AND r.access_end IS NOT NULL
        )
      )
  )
INSERT INTO
  workspace_exam_grace_snapshots (workspace_id, workspace_version, deadline)
SELECT
  workspace_id,
  workspace_version,
  deadline
FROM
  current_deadlines
WHERE
  deadline IS NOT NULL
  AND (
    reset_at IS NULL
    OR reset_at <= deadline
  )
  AND deadline >= now() - interval '1 minute'
  AND deadline <= now() + interval '10 seconds'
  AND NOT EXISTS (
    SELECT
      1
    FROM
      workspace_exam_grace_snapshots s
    WHERE
      s.workspace_id = current_deadlines.workspace_id
      AND s.workspace_version = current_deadlines.workspace_version
      AND s.deadline = current_deadlines.deadline
  )
ON CONFLICT (workspace_id, workspace_version, deadline) DO NOTHING;

-- BLOCK select_snapshot
SELECT
  s.*
FROM
  workspace_exam_grace_snapshots s
  JOIN workspaces w ON w.id = s.workspace_id
WHERE
  s.workspace_id = $workspace_id
  AND s.deadline = $deadline
  AND (
    s.workspace_version = w.version
    OR w.reset_at > s.deadline
  )
ORDER BY
  s.workspace_version DESC
LIMIT
  1;

-- BLOCK has_source
SELECT
  EXISTS (
    SELECT
      1
    FROM
      workspace_exam_grace_sources
    WHERE
      workspace_id = $workspace_id
  );
