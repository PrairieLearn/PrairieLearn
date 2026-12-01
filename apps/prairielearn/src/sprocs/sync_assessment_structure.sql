CREATE FUNCTION sync_assessment_structure(
    syncing_assessment_id bigint,
    syncing_course_id bigint,
    assessment_data jsonb,
    check_sharing_on_sync boolean
) RETURNS void
AS $$
DECLARE
    zone JSONB;
    alternative_pool JSONB;
    assessment_question JSONB;
    new_question_id bigint;
    zone_index integer;
    new_zone_id bigint;
    new_alternative_group_id bigint;
    new_assessment_question_id bigint;
    new_assessment_question_ids bigint[];
    question_grading_method enum_grading_method;
    computed_manual_points double precision;
    computed_max_auto_points double precision;
BEGIN
    -- Insert all zones for this assessment
    zone_index := 0;
    FOR zone IN SELECT * FROM JSONB_ARRAY_ELEMENTS(assessment_data->'zones') LOOP
        INSERT INTO zones (
            assessment_id,
            number,
            title,
            max_points,
            number_choose,
            best_questions,
            lockpoint,
            advance_score_perc,
            json_allow_real_time_grading,
            json_grade_rate_minutes,
            json_can_view,
            json_can_submit,
            json_comment
        )
        VALUES (
            syncing_assessment_id,
            (zone->>'number')::integer,
            zone->>'title',
            (zone->>'max_points')::double precision,
            (zone->>'number_choose')::integer,
            (zone->>'best_questions')::integer,
            (zone->>'lockpoint')::boolean,
            (zone->>'advance_score_perc')::double precision,
            (zone->>'allow_real_time_grading')::boolean,
            (zone->>'grade_rate_minutes')::double precision,
            ARRAY(SELECT * FROM JSONB_ARRAY_ELEMENTS_TEXT(zone->'json_can_view')),
            ARRAY(SELECT * FROM JSONB_ARRAY_ELEMENTS_TEXT(zone->'json_can_submit')),
            (zone->'comment')
        )
        ON CONFLICT (number, assessment_id) DO UPDATE
        SET
            title = EXCLUDED.title,
            max_points = EXCLUDED.max_points,
            number_choose = EXCLUDED.number_choose,
            best_questions = EXCLUDED.best_questions,
            lockpoint = EXCLUDED.lockpoint,
            advance_score_perc = EXCLUDED.advance_score_perc,
            json_allow_real_time_grading = EXCLUDED.json_allow_real_time_grading,
            json_grade_rate_minutes = EXCLUDED.json_grade_rate_minutes,
            json_can_view = EXCLUDED.json_can_view,
            json_can_submit = EXCLUDED.json_can_submit,
            json_comment = EXCLUDED.json_comment
        RETURNING id INTO new_zone_id;

        -- Insert each alternative pool in this zone
        FOR alternative_pool IN SELECT * FROM JSONB_ARRAY_ELEMENTS(assessment_data->'alternativePools'->zone_index) LOOP
            INSERT INTO alternative_groups (
                advance_score_perc,
                assessment_id,
                json_allow_real_time_grading,
                json_auto_points,
                json_can_submit,
                json_can_view,
                json_comment,
                json_force_max_points,
                json_grade_rate_minutes,
                json_has_alternatives,
                json_manual_points,
                json_max_auto_points,
                json_max_points,
                json_points,
                json_tries_per_variant,
                number,
                number_choose,
                zone_id
            ) VALUES (
                (alternative_pool->>'advance_score_perc')::double precision,
                syncing_assessment_id,
                (alternative_pool->>'json_allow_real_time_grading')::boolean,
                alternative_pool->'json_auto_points',
                ARRAY(SELECT * FROM JSONB_ARRAY_ELEMENTS_TEXT(alternative_pool->'json_can_submit')),
                ARRAY(SELECT * FROM JSONB_ARRAY_ELEMENTS_TEXT(alternative_pool->'json_can_view')),
                (alternative_pool->'comment'),
                (alternative_pool->>'json_force_max_points')::boolean,
                (alternative_pool->>'json_grade_rate_minutes')::double precision,
                (alternative_pool->>'json_has_alternatives')::boolean,
                (alternative_pool->>'json_manual_points')::double precision,
                (alternative_pool->>'json_max_auto_points')::double precision,
                (alternative_pool->>'json_max_points')::double precision,
                alternative_pool->'json_points',
                (alternative_pool->>'json_tries_per_variant')::integer,
                (alternative_pool->>'number')::integer,
                (alternative_pool->>'number_choose')::integer,
                new_zone_id
            )                 ON CONFLICT (number, assessment_id) DO UPDATE
            SET
                advance_score_perc = EXCLUDED.advance_score_perc,
                json_allow_real_time_grading = EXCLUDED.json_allow_real_time_grading,
                json_auto_points = EXCLUDED.json_auto_points,
                json_can_submit = EXCLUDED.json_can_submit,
                json_can_view = EXCLUDED.json_can_view,
                json_comment = EXCLUDED.json_comment,
                json_force_max_points = EXCLUDED.json_force_max_points,
                json_grade_rate_minutes = EXCLUDED.json_grade_rate_minutes,
                json_has_alternatives = EXCLUDED.json_has_alternatives,
                json_manual_points = EXCLUDED.json_manual_points,
                json_max_auto_points = EXCLUDED.json_max_auto_points,
                json_max_points = EXCLUDED.json_max_points,
                json_points = EXCLUDED.json_points,
                json_tries_per_variant = EXCLUDED.json_tries_per_variant,
                number_choose = EXCLUDED.number_choose,
                zone_id = EXCLUDED.zone_id
            RETURNING id INTO new_alternative_group_id;

            -- Insert an assessment question for each question in this alternative pool
            FOR assessment_question IN SELECT * FROM JSONB_ARRAY_ELEMENTS(alternative_pool->'questions') LOOP
                IF (assessment_question->>'has_split_points')::boolean THEN
                    computed_manual_points := (assessment_question->>'manual_points')::double precision;
                    computed_max_auto_points := (assessment_question->>'max_points')::double precision;
                ELSE
                    SELECT grading_method INTO question_grading_method
                    FROM questions q
                    WHERE q.id = (assessment_question->>'question_id')::bigint;

                    IF FOUND AND question_grading_method = 'Manual' THEN
                        computed_manual_points := (assessment_question->>'max_points')::double precision;
                        computed_max_auto_points := 0;
                    ELSE
                        computed_manual_points := 0;
                        computed_max_auto_points := (assessment_question->>'max_points')::double precision;
                    END IF;
                END IF;

                IF (assessment_question->>'question_id')::bigint IS NULL THEN
                    -- During local dev, if a shared question is not present we can insert dummy values
                    -- into the questions table to enable sync success. The placeholder keeps the
                    -- authored `@sharing_name/qid` reference so the assessment editor can preserve it.
                    -- This code should never be reached in production.
                    IF check_sharing_on_sync THEN
                        RAISE EXCEPTION 'Question ID should not be null';
                    END IF;

                    INSERT INTO questions AS dest (course_id, qid, uuid, deleted_at)
                    VALUES (syncing_course_id, assessment_question->>'qid', null, null) RETURNING dest.id INTO new_question_id;
                ELSE
                    new_question_id := (assessment_question->>'question_id')::bigint;
                END IF;

                INSERT INTO assessment_questions AS aq (
                    number,
                    max_points,
                    max_manual_points,
                    max_auto_points,
                    init_points,
                    points_list,
                    force_max_points,
                    tries_per_variant,
                    grade_rate_minutes,
                    json_grade_rate_minutes,
                    allow_real_time_grading,
                    json_allow_real_time_grading,
                    deleted_at,
                    assessment_id,
                    question_id,
                    alternative_group_id,
                    number_in_alternative_group,
                    advance_score_perc,
                    effective_advance_score_perc,
                    json_comment,
                    json_points,
                    json_auto_points,
                    json_manual_points,
                    json_max_points,
                    json_max_auto_points,
                    json_force_max_points,
                    json_tries_per_variant,
                    preferences
                ) VALUES (
                    (assessment_question->>'number')::integer,
                    COALESCE(computed_manual_points, 0) + COALESCE(computed_max_auto_points, 0),
                    COALESCE(computed_manual_points, 0),
                    COALESCE(computed_max_auto_points, 0),
                    (assessment_question->>'init_points')::double precision,
                    jsonb_array_to_double_precision_array(assessment_question->'points_list'),
                    (assessment_question->>'force_max_points')::boolean,
                    (assessment_question->>'tries_per_variant')::integer,
                    (assessment_question->>'grade_rate_minutes')::double precision,
                    (assessment_question->>'json_grade_rate_minutes')::double precision,
                    (assessment_question->>'allow_real_time_grading')::boolean,
                    (assessment_question->>'json_allow_real_time_grading')::boolean,
                    NULL,
                    syncing_assessment_id,
                    new_question_id,
                    new_alternative_group_id,
                    (assessment_question->>'number_in_alternative_group')::integer,
                    (assessment_question->>'advance_score_perc')::double precision,
                    (assessment_question->>'effective_advance_score_perc')::double precision,
                    (assessment_question->'comment'),
                    assessment_question->'json_points',
                    assessment_question->'json_auto_points',
                    (assessment_question->>'json_manual_points')::double precision,
                    (assessment_question->>'json_max_points')::double precision,
                    (assessment_question->>'json_max_auto_points')::double precision,
                    (assessment_question->>'json_force_max_points')::boolean,
                    (assessment_question->>'json_tries_per_variant')::integer,
                    (assessment_question->'preferences')
                )                     ON CONFLICT (question_id, assessment_id) DO UPDATE
                SET
                    number = EXCLUDED.number,
                    max_points = EXCLUDED.max_points,
                    max_manual_points = EXCLUDED.max_manual_points,
                    max_auto_points = EXCLUDED.max_auto_points,
                    points_list = EXCLUDED.points_list,
                    init_points = EXCLUDED.init_points,
                    force_max_points = EXCLUDED.force_max_points,
                    tries_per_variant = EXCLUDED.tries_per_variant,
                    grade_rate_minutes = EXCLUDED.grade_rate_minutes,
                    json_grade_rate_minutes = EXCLUDED.json_grade_rate_minutes,
                    allow_real_time_grading = EXCLUDED.allow_real_time_grading,
                    json_allow_real_time_grading = EXCLUDED.json_allow_real_time_grading,
                    deleted_at = EXCLUDED.deleted_at,
                    alternative_group_id = EXCLUDED.alternative_group_id,
                    number_in_alternative_group = EXCLUDED.number_in_alternative_group,
                    question_id = EXCLUDED.question_id,
                    advance_score_perc = EXCLUDED.advance_score_perc,
                    effective_advance_score_perc = EXCLUDED.effective_advance_score_perc,
                    json_comment = EXCLUDED.json_comment,
                    json_points = EXCLUDED.json_points,
                    json_auto_points = EXCLUDED.json_auto_points,
                    json_manual_points = EXCLUDED.json_manual_points,
                    json_max_points = EXCLUDED.json_max_points,
                    json_max_auto_points = EXCLUDED.json_max_auto_points,
                    json_force_max_points = EXCLUDED.json_force_max_points,
                    json_tries_per_variant = EXCLUDED.json_tries_per_variant,
                    preferences = EXCLUDED.preferences
                RETURNING aq.id INTO new_assessment_question_id;
                new_assessment_question_ids := array_append(new_assessment_question_ids, new_assessment_question_id);

                -- If the assessment is configured as group work, sync the role permissions.
                IF (assessment_data->>'team_work')::boolean THEN
                    INSERT INTO assessment_question_role_permissions (
                        assessment_question_id,
                        team_role_id,
                        can_view,
                        can_submit
                    ) SELECT
                        new_assessment_question_id,
                        gr.id,
                        (gr.role_name IN (SELECT * FROM JSONB_ARRAY_ELEMENTS_TEXT(assessment_question->'can_view'))),
                        (gr.role_name IN (SELECT * FROM JSONB_ARRAY_ELEMENTS_TEXT(assessment_question->'can_submit')))
                    FROM team_roles AS gr
                    WHERE gr.assessment_id = syncing_assessment_id
                    ON CONFLICT (assessment_question_id, team_role_id)
                    DO UPDATE
                    SET
                        can_view = EXCLUDED.can_view,
                        can_submit = EXCLUDED.can_submit;
                END IF;
            END LOOP;
        END LOOP;
        zone_index := zone_index + 1;
    END LOOP;

    -- Delete excess zones for this assessment
    DELETE FROM zones
    WHERE
        assessment_id = syncing_assessment_id
        AND number > jsonb_array_length(assessment_data->'zones');

    -- Delete excess alternative pools for this assessment
    DELETE FROM alternative_groups
    WHERE
        assessment_id = syncing_assessment_id
        AND ((number < 1) OR (number > (assessment_data->>'lastAlternativePoolNumber')::integer));

    -- Soft-delete unused assessment questions
    UPDATE assessment_questions AS aq
    SET
        deleted_at = CURRENT_TIMESTAMP
    WHERE
        aq.assessment_id = syncing_assessment_id
        AND aq.deleted_at IS NULL
        AND aq.id NOT IN (SELECT unnest(new_assessment_question_ids));
END;
$$ LANGUAGE plpgsql VOLATILE;
