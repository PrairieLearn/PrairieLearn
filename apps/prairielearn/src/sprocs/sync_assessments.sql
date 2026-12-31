CREATE FUNCTION
    sync_assessments(
        IN disk_assessments_data jsonb[],
        IN syncing_course_id bigint,
        IN syncing_course_instance_id bigint,
        IN check_sharing_on_sync boolean,
        OUT name_to_id_map jsonb
    )
AS $$
DECLARE
    missing_dest_short_names TEXT;
    missing_src_short_names TEXT;
    mismatched_uuid_short_names TEXT;
    valid_assessment record;
    group_role JSONB;
    valid_group_role record;
    access_rule JSONB;
    new_assessment_id bigint;
    new_assessment_ids bigint[];
    bad_assessments text;
    new_group_role_names text[];
    new_group_role_name text;
BEGIN
    -- The sync algorithm used here is described in the preprint
    -- "Preserving identity during opportunistic unidirectional
    -- synchronization via two-fold identifiers".

    -- Move all our data into a temporary table so it's easier to work with

    DROP TABLE IF EXISTS disk_assessments;
    CREATE TEMPORARY TABLE disk_assessments (
        short_name TEXT NOT NULL,
        uuid uuid,
        errors TEXT,
        warnings TEXT,
        data JSONB
    ) ON COMMIT DROP;

    INSERT INTO disk_assessments (
        short_name,
        uuid,
        errors,
        warnings,
        data
    ) SELECT
        entries->>0,
        (entries->>1)::uuid,
        entries->>2,
        entries->>3,
        (entries->4)::JSONB
    FROM UNNEST(disk_assessments_data) AS entries;

    -- Synchronize the dest (assessments) with the src
    -- (disk_assessments). This soft-deletes, un-soft-deletes, and
    -- inserts new rows in assessments. No data is synced yet. Only the
    -- (id, course_instance_id, uuid, short_name, deleted_at) columns are used.

    WITH
    matched_rows AS (
        -- See `sync_questions.sql` for an explanation of the use of DISTINCT ON.
        SELECT DISTINCT ON (src_short_name)
            src.short_name AS src_short_name,
            src.uuid AS src_uuid,
            dest.id AS dest_id
        FROM disk_assessments AS src LEFT JOIN assessments AS dest ON (
            dest.course_instance_id = syncing_course_instance_id
            AND (
                src.uuid = dest.uuid
                OR (
                    (src.uuid IS NULL OR dest.uuid IS NULL)
                    AND src.short_name = dest.short_name AND dest.deleted_at IS NULL
                )
            )
        )
        ORDER BY src_short_name, (src.uuid = dest.uuid) DESC NULLS LAST
    ),
    deactivate_unmatched_dest_rows AS (
        UPDATE assessments AS dest
        SET deleted_at = now()
        WHERE dest.id NOT IN (
            SELECT dest_id FROM matched_rows WHERE dest_id IS NOT NULL
        ) AND dest.deleted_at IS NULL AND dest.course_instance_id = syncing_course_instance_id
    ),
    update_matched_dest_rows AS (
        UPDATE assessments AS dest
        SET
            short_name = src_short_name,
            uuid = src_uuid,
            deleted_at = NULL,
            -- Statistics may have become stale while the assessment was deleted.
            statistics_last_updated_at = CASE
                WHEN dest.deleted_at IS NOT NULL THEN now() - interval '100 years'
                ELSE dest.statistics_last_updated_at
            END
        FROM matched_rows
        WHERE dest.id = dest_id AND dest.course_instance_id = syncing_course_instance_id
    ),
    insert_unmatched_src_rows AS (
        INSERT INTO assessments AS dest (course_instance_id, short_name, uuid, deleted_at)
        SELECT syncing_course_instance_id, src_short_name, src_uuid, NULL
        FROM matched_rows
        WHERE dest_id IS NULL
        RETURNING dest.short_name AS src_short_name, dest.id AS inserted_dest_id
    )
    -- Map assessment short names to database IDs for the caller.
    SELECT jsonb_object_agg(src_short_name, COALESCE(dest_id, inserted_dest_id))
    INTO name_to_id_map
    FROM matched_rows LEFT JOIN insert_unmatched_src_rows USING (src_short_name);

    -- Internal consistency checks to ensure that dest (assessments) and
    -- src (disk_assessments) are in fact synchronized.

    SELECT string_agg(src.short_name, ', ')
    INTO missing_dest_short_names
    FROM disk_assessments AS src
    WHERE src.short_name NOT IN (SELECT dest.short_name FROM assessments AS dest WHERE dest.course_instance_id = syncing_course_instance_id AND dest.deleted_at IS NULL);
    IF (missing_dest_short_names IS NOT NULL) THEN
        RAISE EXCEPTION 'Assertion failure: assessment short names on disk but not synced to DB: %', missing_dest_short_names;
    END IF;

    SELECT string_agg(dest.short_name, ', ')
    INTO missing_src_short_names
    FROM assessments AS dest
    WHERE dest.course_instance_id = syncing_course_instance_id AND dest.deleted_at IS NULL AND dest.short_name NOT IN (SELECT src.short_name FROM disk_assessments AS src);
    IF (missing_src_short_names IS NOT NULL) THEN
        RAISE EXCEPTION 'Assertion failure: assessment short names in DB but not on disk: %', missing_src_short_names;
    END IF;

    SELECT string_agg(src.short_name, ', ')
    INTO mismatched_uuid_short_names
    FROM disk_assessments AS src JOIN assessments AS dest ON (dest.course_instance_id = syncing_course_instance_id AND dest.short_name = src.short_name AND dest.deleted_at IS NULL)
    WHERE NOT (src.uuid = dest.uuid OR src.uuid IS NULL);
    IF (mismatched_uuid_short_names IS NOT NULL) THEN
        RAISE EXCEPTION 'Assertion failure: assessment short names on disk with mismatched UUIDs in DB: %', mismatched_uuid_short_names;
    END IF;

    -- At this point, there will be exactly one non-deleted row for each assessment short name
    -- that we loaded from disk. It is now safe to update all those rows with
    -- the new information from disk (if we have any).

    FOR valid_assessment IN (
        SELECT short_name, data, warnings
        FROM disk_assessments AS src
        WHERE (src.errors IS NULL OR src.errors = '')
    ) LOOP
        UPDATE assessments AS a
        SET
            type = (valid_assessment.data->>'type')::enum_assessment_type,
            number = valid_assessment.data->>'number',
            title = valid_assessment.data->>'title',
            config = valid_assessment.data->'config',
            multiple_instance = (valid_assessment.data->>'multiple_instance')::boolean,
            shuffle_questions = (valid_assessment.data->>'shuffle_questions')::boolean,
            max_points = (valid_assessment.data->>'max_points')::double precision,
            max_bonus_points = (valid_assessment.data->>'max_bonus_points')::double precision,
            auto_close = (valid_assessment.data->>'auto_close')::boolean,
            text = valid_assessment.data->>'text',
            assessment_set_id = aggregates.assessment_set_id,
            assessment_module_id = aggregates.assessment_module_id,
            constant_question_value = (valid_assessment.data->>'constant_question_value')::boolean,
            allow_issue_reporting = (valid_assessment.data->>'allow_issue_reporting')::boolean,
            json_allow_real_time_grading = (valid_assessment.data->>'json_allow_real_time_grading')::boolean,
            require_honor_code = (valid_assessment.data->>'require_honor_code')::boolean,
            honor_code = valid_assessment.data->>'honor_code',
            allow_personal_notes = (valid_assessment.data->>'allow_personal_notes')::boolean,
            show_question_titles = (valid_assessment.data->>'show_question_titles')::boolean,
            group_work = (valid_assessment.data->>'group_work')::boolean,
            advance_score_perc = (valid_assessment.data->>'advance_score_perc')::double precision,
            json_grade_rate_minutes = (valid_assessment.data->>'grade_rate_minutes')::double precision,
            json_can_view = ARRAY(SELECT * FROM JSONB_ARRAY_ELEMENTS_TEXT(valid_assessment.data->'json_can_view')),
            json_can_submit = ARRAY(SELECT * FROM JSONB_ARRAY_ELEMENTS_TEXT(valid_assessment.data->'json_can_submit')),
            modern_access_control = (valid_assessment.data->>'modern_access_control')::boolean,
            json_comment = (valid_assessment.data->'comment'),
            share_source_publicly = (valid_assessment.data->>'share_source_publicly')::boolean,
            sync_errors = NULL,
            sync_warnings = valid_assessment.warnings
        FROM
            (
                SELECT
                    short_name,
                    (SELECT id FROM assessment_sets WHERE name = da.data->>'set_name' AND course_id = syncing_course_id) AS assessment_set_id,
                    (SELECT id FROM assessment_modules WHERE name = da.data->>'assessment_module_name' AND course_id = syncing_course_id) AS assessment_module_id
                FROM disk_assessments AS da
            ) AS aggregates
        WHERE
            a.short_name = valid_assessment.short_name
            AND a.deleted_at IS NULL
            AND a.short_name = aggregates.short_name
            AND a.course_instance_id = syncing_course_instance_id
        RETURNING id INTO new_assessment_id;
        new_assessment_ids = array_append(new_assessment_ids, new_assessment_id);

        -- if it is a group work try to insert a group_config
        IF (valid_assessment.data->>'group_work')::boolean THEN
            INSERT INTO group_configs (
                course_instance_id,
                assessment_id,
                maximum,
                minimum,
                student_authz_create,
                student_authz_choose_name,
                student_authz_join,
                student_authz_leave,
                has_roles
            ) VALUES (
                syncing_course_instance_id,
                new_assessment_id,
                (valid_assessment.data->>'group_max_size')::bigint,
                (valid_assessment.data->>'group_min_size')::bigint,
                (valid_assessment.data->>'student_group_create')::boolean,
                (valid_assessment.data->>'student_group_choose_name')::boolean,
                (valid_assessment.data->>'student_group_join')::boolean,
                (valid_assessment.data->>'student_group_leave')::boolean,
                (valid_assessment.data->>'has_roles')::boolean
            ) ON CONFLICT (assessment_id)
            DO UPDATE
            SET
                maximum = EXCLUDED.maximum,
                minimum = EXCLUDED.minimum,
                student_authz_create = EXCLUDED.student_authz_create,
                student_authz_choose_name = EXCLUDED.student_authz_choose_name,
                student_authz_join = EXCLUDED.student_authz_join,
                student_authz_leave = EXCLUDED.student_authz_leave,
                has_roles = EXCLUDED.has_roles,
                deleted_at = NULL;

            -- Insert all group roles
            new_group_role_names := ARRAY[]::text[];
            FOR group_role IN SELECT * FROM JSONB_ARRAY_ELEMENTS(valid_assessment.data->'groupRoles') LOOP
                INSERT INTO group_roles (
                    role_name,
                    assessment_id,
                    minimum,
                    maximum,
                    can_assign_roles
                ) VALUES (
                    (group_role->>'role_name'),
                    new_assessment_id,
                    -- Insert default values where necessary
                    CASE WHEN group_role ? 'minimum' THEN (group_role->>'minimum')::integer ELSE 0 END,
                    (group_role->>'maximum')::integer,
                    CASE WHEN group_role ? 'can_assign_roles' THEN (group_role->>'can_assign_roles')::boolean ELSE FALSE END
                ) ON CONFLICT (role_name, assessment_id)
                DO UPDATE
                SET
                    role_name = EXCLUDED.role_name,
                    minimum = EXCLUDED.minimum,
                    maximum = EXCLUDED.maximum,
                    can_assign_roles = EXCLUDED.can_assign_roles
                RETURNING group_roles.role_name INTO new_group_role_name;
                new_group_role_names := array_append(new_group_role_names, new_group_role_name);
            END LOOP;

            -- Delete excess group roles
            DELETE FROM group_roles
            WHERE
                assessment_id = new_assessment_id
                AND role_name != ALL (new_group_role_names);

        ELSE
            UPDATE group_configs
            SET deleted_at = now()
            WHERE assessment_id = new_assessment_id;
        END IF;

        -- Now process all access rules for this assessment
        FOR access_rule IN SELECT * FROM JSONB_ARRAY_ELEMENTS(valid_assessment.data->'allowAccess') LOOP
            INSERT INTO assessment_access_rules (
                assessment_id,
                number,
                mode,
                credit,
                uids,
                time_limit_min,
                password,
                exam_uuid,
                start_date,
                end_date,
                show_closed_assessment,
                show_closed_assessment_score,
                active,
                json_comment)
            (
                SELECT
                    new_assessment_id,
                    (access_rule->>'number')::integer,
                    (access_rule->>'mode')::enum_mode,
                    (access_rule->>'credit')::integer,
                    jsonb_array_to_text_array(access_rule->'uids'),
                    (access_rule->>'time_limit_min')::integer,
                    access_rule->>'password',
                    (access_rule->>'exam_uuid')::uuid,
                    (access_rule->>'start_date')::timestamptz,
                    (access_rule->>'end_date')::timestamptz,
                    (access_rule->>'show_closed_assessment')::boolean,
                    (access_rule->>'show_closed_assessment_score')::boolean,
                    (access_rule->>'active')::boolean,
                    (access_rule->'comment')
                FROM assessments AS a
                WHERE
                    a.id = new_assessment_id
            )
            ON CONFLICT (number, assessment_id) DO UPDATE
            SET
                mode = EXCLUDED.mode,
                credit = EXCLUDED.credit,
                time_limit_min = EXCLUDED.time_limit_min,
                password = EXCLUDED.password,
                exam_uuid = EXCLUDED.exam_uuid,
                uids = EXCLUDED.uids,
                start_date = EXCLUDED.start_date,
                end_date = EXCLUDED.end_date,
                show_closed_assessment = EXCLUDED.show_closed_assessment,
                show_closed_assessment_score = EXCLUDED.show_closed_assessment_score,
                active = EXCLUDED.active,
                json_comment = EXCLUDED.json_comment;
        END LOOP;

        -- Delete excess access rules
        DELETE FROM assessment_access_rules
        WHERE
            assessment_id = new_assessment_id
            AND number > jsonb_array_length(valid_assessment.data->'allowAccess');

        PERFORM sync_assessment_structure(
            new_assessment_id, syncing_course_id, valid_assessment.data, check_sharing_on_sync
        );
    END LOOP;

    -- Now that all assessments have numbers, make a second pass over them to
    -- assign every assessment an order_by attribute. This computes the natural
    -- ordering over all assessments.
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
        AND a.course_instance_id = syncing_course_instance_id;

    -- Second pass: add errors and warnings where needed
    -- Also add an assessment_set_id if we don't have one yet, to
    -- catch cases where we are adding a new assessment set that has
    -- errors and so was skipped above.
    UPDATE assessments AS a
    SET
        sync_errors = da.errors,
        sync_warnings = da.warnings,
        assessment_set_id = COALESCE(a.assessment_set_id,
            (SELECT id FROM assessment_sets WHERE name = 'Unknown' AND course_id = syncing_course_id))
    FROM disk_assessments AS da
    WHERE
        a.short_name = da.short_name
        AND a.deleted_at IS NULL
        AND a.course_instance_id = syncing_course_instance_id
        AND (da.errors IS NOT NULL AND da.errors != '');

    -- Ensure all assessments have an assessment module. We'll use the "Default"
    -- module if one is not specified. The assessment module syncing code will
    -- ensure that such a module exists.
    UPDATE assessments AS a
    SET
        assessment_module_id = COALESCE(a.assessment_module_id,
            (SELECT id FROM assessment_modules WHERE name = 'Default' AND course_id = syncing_course_id))
    WHERE a.deleted_at IS NULL
    AND a.course_instance_id = syncing_course_instance_id;

    -- Finally, clean up any other leftover models

    -- Soft-delete unused assessment questions
    UPDATE assessment_questions AS aq
    SET
        deleted_at = CURRENT_TIMESTAMP
    FROM
        assessments AS a
    WHERE
        a.id = aq.assessment_id
        AND a.course_instance_id = syncing_course_instance_id
        AND aq.deleted_at IS NULL
        AND a.deleted_at IS NOT NULL;

    -- Delete unused assessment access rules
    DELETE FROM assessment_access_rules AS aar
    USING assessments AS a
    WHERE
        aar.assessment_id = a.id
        AND a.deleted_at IS NOT NULL
        AND a.course_instance_id = syncing_course_instance_id;

    -- Delete JSON-synced access control rules for soft-deleted assessments.
    -- Enrollment rules (target_type = 'enrollment') are deliberately kept so
    -- that if an instructor restores a soft-deleted assessment, the enrollment-
    -- specific rules (which are not persisted in JSON) come back automatically.
    DELETE FROM assessment_access_control_rules AS aacr
    USING assessments AS a
    WHERE
        aacr.assessment_id = a.id
        AND a.deleted_at IS NOT NULL
        AND a.course_instance_id = syncing_course_instance_id
        AND aacr.target_type IN ('none', 'student_label');

    -- Delete unused zones
    DELETE FROM zones AS z
    USING assessments AS a
    WHERE
        z.assessment_id = a.id
        AND a.deleted_at IS NOT NULL
        AND a.course_instance_id = syncing_course_instance_id;

    -- Internal consistency check. All assessments should have an
    -- assessment set, assessment module, and number.
    SELECT string_agg(a.id::text, ', ')
    INTO bad_assessments
    FROM assessments AS a
    WHERE
        a.deleted_at IS NULL
        AND a.course_instance_id = syncing_course_instance_id
        AND (
            a.assessment_set_id IS NULL
            OR a.number IS NULL
            OR a.assessment_module_id IS NULL
        );
    IF (bad_assessments IS NOT NULL) THEN
        RAISE EXCEPTION 'Assertion failure: Assessment IDs without set, number, or module: %', bad_assessments;
    END IF;
END;
$$ LANGUAGE plpgsql VOLATILE;
