CREATE FUNCTION sync_assessment_order(syncing_course_instance_id bigint)
RETURNS void
AS $$
BEGIN
    -- Source: http://www.rhodiumtoad.org.uk/junk/naturalsort.sql
    UPDATE assessments AS a
    SET order_by = assessments_with_ordinality.order_by
    FROM (
        SELECT
            short_name,
            row_number() OVER (
                ORDER BY (
                    SELECT
                        string_agg(
                            convert_to(
                                coalesce(
                                    r[2],
                                    length(length(r[1])::text) || length(r[1])::text || r[1]
                                ),
                                'SQL_ASCII'
                            ),
                            '\x00'
                        )
                    FROM
                        regexp_matches(number, '0*([0-9]+)|([^0-9]+)', 'g') r
                ) ASC,
                -- In case two assessments have the same number, fall back to
                -- ordering by the ID to ensure a stable sort.
                id ASC
            ) AS order_by
        FROM assessments
        WHERE
            course_instance_id = syncing_course_instance_id
            AND deleted_at IS NULL
    ) AS assessments_with_ordinality
    WHERE
        a.short_name = assessments_with_ordinality.short_name
        AND a.course_instance_id = syncing_course_instance_id
        AND a.order_by IS DISTINCT FROM assessments_with_ordinality.order_by;
END;
$$ LANGUAGE plpgsql VOLATILE;
