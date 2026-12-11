-- BLOCK clear_placeholder_reference
UPDATE questions AS q
SET
  qid = NULL
FROM
  assessment_questions AS aq
WHERE
  aq.question_id = q.id
  AND aq.assessment_id = $assessment_id
  AND aq.deleted_at IS NULL
  AND q.qid = $qid;

-- BLOCK select_structure
SELECT
  (
    SELECT
      COALESCE(
        jsonb_agg(
          to_jsonb(z.*)
          ORDER BY
            z.id
        ),
        '[]'::jsonb
      )
    FROM
      zones AS z
    WHERE
      z.assessment_id = $assessment_id
  ) AS zones,
  (
    SELECT
      COALESCE(
        jsonb_agg(
          to_jsonb(ag.*)
          ORDER BY
            ag.id
        ),
        '[]'::jsonb
      )
    FROM
      alternative_groups AS ag
    WHERE
      ag.assessment_id = $assessment_id
  ) AS alternative_groups,
  (
    SELECT
      COALESCE(
        jsonb_agg(
          to_jsonb(aq.*)
          ORDER BY
            aq.id
        ),
        '[]'::jsonb
      )
    FROM
      assessment_questions AS aq
    WHERE
      aq.assessment_id = $assessment_id
  ) AS questions;
