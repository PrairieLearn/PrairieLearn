-- BLOCK select_optional_context
SELECT
  to_jsonb(ai.*) AS assessment_instance,
  to_jsonb(a.*) AS assessment
FROM
  assessment_instances ai
  JOIN assessments a ON a.id = ai.assessment_id
  JOIN course_instances ci ON ci.id = a.course_instance_id
  JOIN courses c ON c.id = ci.course_id
WHERE
  ai.id = $assessment_instance_id
  AND ci.id = $course_instance_id
  AND c.id = $course_id
  AND a.deleted_at IS NULL
  AND ci.deleted_at IS NULL
  AND c.deleted_at IS NULL
  AND (
    (
      NOT a.team_work
      AND ai.user_id = $user_id
    )
    OR (
      a.team_work
      AND EXISTS (
        SELECT
          1
        FROM
          team_users tu
          JOIN teams t ON t.id = tu.team_id
        WHERE
          tu.team_id = ai.team_id
          AND tu.user_id = $user_id
          AND t.deleted_at IS NULL
      )
    )
  );

-- BLOCK select_optional_reservation
SELECT
  r.id,
  r.access_start,
  r.access_end
FROM
  pt_reservations r
  JOIN pt_enrollments pe ON pe.id = r.enrollment_id
  JOIN pt_exams x ON x.id = r.exam_id
  JOIN assessments a ON a.id = $assessment_id
  LEFT JOIN LATERAL (
    SELECT
      aar.credit,
      aar.number
    FROM
      assessment_access_rules aar
    WHERE
      NOT a.modern_access_control
      AND aar.assessment_id = a.id
      AND aar.exam_uuid = x.uuid
      AND aar.mode = 'Exam'
      AND aar.active
      AND (
        aar.uids IS NULL
        OR $uid::text = ANY (aar.uids)
      )
      AND (
        aar.start_date IS NULL
        OR (
          CASE
            WHEN $as_of::timestamptz < r.access_end THEN $as_of::timestamptz
            ELSE r.access_end - INTERVAL '1 millisecond'
          END
        ) >= aar.start_date
      )
      AND (
        aar.end_date IS NULL
        OR (
          CASE
            WHEN $as_of::timestamptz < r.access_end THEN $as_of::timestamptz
            ELSE r.access_end - INTERVAL '1 millisecond'
          END
        ) <= aar.end_date
      )
    ORDER BY
      aar.credit DESC NULLS LAST,
      aar.number ASC
    LIMIT
      1
  ) legacy_rule ON TRUE
  LEFT JOIN LATERAL (
    SELECT
      acpe.uuid
    FROM
      assessment_access_control_rules aacr
      JOIN assessment_access_control_prairietest_exams acpe ON acpe.assessment_access_control_rule_id = aacr.id
    WHERE
      a.modern_access_control
      AND aacr.assessment_id = a.id
      AND aacr.target_type = 'none'
      AND acpe.uuid = x.uuid
      AND NOT acpe.read_only
    LIMIT
      1
  ) modern_exam ON TRUE
WHERE
  pe.user_id = $user_id
  AND r.access_start IS NOT NULL
  AND r.access_end IS NOT NULL
  AND r.access_start <= $as_of::timestamptz
  AND (
    $reference_date::timestamptz IS NULL
    OR $reference_date::timestamptz <= r.access_end
  )
  AND (
    legacy_rule.number IS NOT NULL
    OR modern_exam.uuid IS NOT NULL
  )
  -- Mirrors ordinary authz precedence (legacy credit/number, modern acpe.uuid ASC in data.sql/resolver.ts).
ORDER BY
  ($as_of::timestamptz <= r.access_end) DESC,
  CASE
    WHEN $as_of::timestamptz > r.access_end THEN r.access_end
  END DESC,
  legacy_rule.credit DESC NULLS LAST,
  legacy_rule.number ASC NULLS LAST,
  modern_exam.uuid ASC NULLS LAST,
  r.id ASC
LIMIT
  1;

-- BLOCK select_optional_reservation_by_id
SELECT
  r.id,
  r.access_start,
  r.access_end
FROM
  pt_reservations r
WHERE
  r.id = $reservation_id
  AND r.access_start IS NOT NULL
  AND r.access_end IS NOT NULL;
