CREATE FUNCTION
    admin_assessment_question_number (
        assessment_question_id bigint
    ) RETURNS text
AS $$
SELECT
    CASE
        WHEN questions_in_same_pool.count = 1 THEN ap.number::text
        ELSE ap.number::text || '.' || aq.number_in_alternative_pool::text
    END
FROM
    assessment_questions AS aq
    JOIN alternative_pools AS ap ON (ap.id = aq.alternative_pool_id)
    JOIN LATERAL (SELECT count(*) FROM assessment_questions WHERE alternative_pool_id = ap.id AND deleted_at IS NULL) AS questions_in_same_pool ON TRUE
WHERE
    aq.id = assessment_question_id;
$$ LANGUAGE SQL;
