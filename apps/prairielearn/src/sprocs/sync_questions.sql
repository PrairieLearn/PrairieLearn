CREATE FUNCTION
    sync_questions(
        IN disk_questions_data jsonb[],
        IN syncing_course_id bigint,
        IN sync_mode text,
        OUT name_to_id_map jsonb,
        OUT link_errors jsonb,
        OUT linked_qids text[]
    )
AS $$
DECLARE
    missing_dest_qids TEXT;
    missing_src_qids TEXT;
    mismatched_uuid_qids TEXT;
BEGIN
    -- The sync algorithm used here is described in the preprint
    -- "Preserving identity during opportunistic unidirectional
    -- synchronization via two-fold identifiers".

    -- Move all our data into a temporary table so it's easier to work with

    DROP TABLE IF EXISTS disk_questions;
    CREATE TEMPORARY TABLE disk_questions (
        qid TEXT NOT NULL,
        uuid uuid,
        errors TEXT,
        warnings TEXT,
        data JSONB,
        source_course_uuid uuid,
        source_question_uuid uuid,
        source_question_id bigint
    ) ON COMMIT DROP;


    INSERT INTO disk_questions (
        qid,
        uuid,
        errors,
        warnings,
        data,
        source_course_uuid,
        source_question_uuid
    ) SELECT
        entries->>0,
        (entries->>1)::uuid,
        entries->>2,
        entries->>3,
        entries->4,
        (entries->4->>'linked_source_course_uuid')::uuid,
        (entries->4->>'linked_source_question_uuid')::uuid
    FROM UNNEST(disk_questions_data) AS entries;

    IF sync_mode NOT IN ('full', 'metadata', 'insert') THEN
        RAISE EXCEPTION 'Unknown question sync mode: %', sync_mode;
    END IF;

    IF sync_mode = 'insert' AND EXISTS (
        SELECT 1
        FROM disk_questions AS src
        JOIN questions AS dest ON dest.course_id = syncing_course_id
            AND (dest.uuid = src.uuid OR (dest.qid = src.qid AND dest.deleted_at IS NULL))
    ) THEN
        RAISE EXCEPTION 'Cannot insert a question with an existing identity';
    END IF;

    IF sync_mode = 'metadata' THEN
        IF EXISTS (
            SELECT 1
            FROM disk_questions AS src
            LEFT JOIN questions AS dest ON (
                dest.course_id = syncing_course_id
                AND dest.qid = src.qid
                AND dest.deleted_at IS NULL
            )
            WHERE dest.id IS NULL OR src.uuid IS DISTINCT FROM dest.uuid
        ) THEN
            RAISE EXCEPTION 'Metadata sync requires an existing question with matching identity';
        END IF;

        SELECT COALESCE(jsonb_object_agg(src.qid, dest.id), '{}'::JSONB)
        INTO name_to_id_map
        FROM disk_questions AS src
        JOIN questions AS dest ON (
            dest.course_id = syncing_course_id
            AND dest.qid = src.qid
            AND dest.deleted_at IS NULL
        );
    ELSE
        -- Synchronize the dest (questions) with the src
        -- (disk_questions). This soft-deletes, un-soft-deletes, and
        -- inserts new rows in questions. No data is synced yet. Only the
        -- (id, course_id, uuid, qid, deleted_at) columns are used.

        WITH
        matched_rows AS (
            -- DISTINCT ON is necessary to ensure that we only try to update one
            -- row per qid. See comment below in ORDER BY for more details.
            SELECT DISTINCT ON (src_qid)
                src.qid AS src_qid,
                src.uuid AS src_uuid,
                dest.id AS dest_id
            FROM disk_questions AS src LEFT JOIN questions AS dest ON (
                sync_mode != 'insert'
                AND dest.course_id = syncing_course_id
                AND (
                    src.uuid = dest.uuid
                    OR (
                        (src.uuid IS NULL OR dest.uuid IS NULL)
                        AND src.qid = dest.qid AND dest.deleted_at IS NULL
                    )
                )
            )
            ORDER BY
                -- This ORDER BY clause is necessary for DISTINCT ON
                src_qid,
                -- Together with the use of DISTINCT ON, this ORDER BY clause
                -- ensures that, when given the choice between matching based on
                -- qid or uuid, we prefer matching based on uuid. This avoids a
                -- scenario where we try to insert a new row with a UUID that's
                -- already in use in another row.
                --
                -- See https://github.com/PrairieLearn/PrairieLearn/issues/6539 for
                -- a case where this occurred, including a description of how to
                -- reproduce it.
                (src.uuid = dest.uuid) DESC NULLS LAST
        ),
        deactivate_unmatched_dest_rows AS (
            UPDATE questions AS dest
            SET deleted_at = now()
            WHERE sync_mode = 'full' AND dest.id NOT IN (
                SELECT dest_id FROM matched_rows WHERE dest_id IS NOT NULL
            ) AND dest.deleted_at IS NULL AND dest.course_id = syncing_course_id
        ),
        update_matched_dest_rows AS (
            UPDATE questions AS dest
            SET qid = src_qid, uuid = src_uuid,
                -- A restored link can share its previous target with the current
                -- owner's link. Activate it after validating the whole input.
                deleted_at = CASE WHEN dest.linked_source_course_uuid IS NOT NULL THEN dest.deleted_at END
            FROM matched_rows
            WHERE dest.id = dest_id AND dest.course_id = syncing_course_id
        ),
        insert_unmatched_src_rows AS (
            INSERT INTO questions AS dest (course_id, qid, uuid, deleted_at)
            SELECT syncing_course_id, src_qid, src_uuid, NULL
            FROM matched_rows
            WHERE dest_id IS NULL
            RETURNING dest.qid AS src_qid, dest.id AS inserted_dest_id
        )
        -- Make a map from QID to ID to return to the caller
        SELECT COALESCE(jsonb_object_agg(src_qid, COALESCE(dest_id, inserted_dest_id)), '{}'::JSONB)
        INTO name_to_id_map
        FROM matched_rows LEFT JOIN insert_unmatched_src_rows USING (src_qid);
    END IF;

    -- Validate against the row chosen by identity reconciliation, including its
    -- QID fallback for older rows without a UUID. A failed edit keeps its last
    -- valid settings and tag assignments, as other question sync errors do.
    WITH link_targets AS (
        SELECT src.qid, CASE
                WHEN (dest.type IS NOT NULL OR dest.linked_source_course_uuid IS NOT NULL)
                    AND (dest.linked_source_course_uuid, dest.linked_source_question_uuid)
                        IS DISTINCT FROM (src.source_course_uuid, src.source_question_uuid)
                    THEN 'Use a new question UUID to change a linked source or convert between authored and linked questions.'
                WHEN publisher.id = syncing_course_id OR source.linked_source_course_uuid IS NOT NULL
                    THEN 'Link to an original question in a different course.'
            END AS error,
            CASE WHEN source.share_publicly AND NOT source.draft THEN source.id END AS source_id
        FROM disk_questions AS src
        JOIN questions AS dest ON dest.id = (name_to_id_map->>src.qid)::bigint
        LEFT JOIN courses AS publisher ON publisher.uuid = src.source_course_uuid AND publisher.deleted_at IS NULL
        LEFT JOIN questions AS source ON source.course_id = publisher.id AND source.uuid = src.source_question_uuid AND source.deleted_at IS NULL
        WHERE (src.source_course_uuid IS NOT NULL OR dest.linked_source_course_uuid IS NOT NULL)
            AND NULLIF(src.errors, '') IS NULL
    ), resolved AS (
        UPDATE disk_questions AS src
        SET errors = target.error, source_question_id = target.source_id
        FROM link_targets AS target
        WHERE src.qid = target.qid
        RETURNING src.qid, src.errors
    )
    SELECT COALESCE(jsonb_object_agg(qid, errors) FILTER (WHERE errors IS NOT NULL), '{}'::jsonb)
    INTO link_errors FROM resolved;

    -- Release a source claimed by an invalid link before activating its replacement.
    -- Keep the invalid row's last declaration and restore its ID for error reporting.
    UPDATE questions AS dest
    SET
        directory = src.qid,
        deleted_at = NULL,
        sync_errors = src.errors,
        sync_warnings = src.warnings
    FROM disk_questions AS src
    WHERE dest.id = (name_to_id_map->>src.qid)::bigint
        AND NULLIF(src.errors, '') IS NOT NULL;

    -- Only the publisher owns executable settings. An unavailable source leaves
    -- the local UUID, topic and tag assignments intact for a later course sync.
    UPDATE questions AS dest
    SET
        directory = src.qid,
        draft = (src.data->>'draft')::boolean,
        topic_id = topic.id,
        json_comment = src.data->'comment',
        linked_source_course_uuid = src.source_course_uuid,
        linked_source_question_uuid = src.source_question_uuid,
        linked_source_question_id = src.source_question_id,
        deleted_at = NULL,
        sync_errors = NULL,
        sync_warnings = src.warnings
    FROM disk_questions AS src
    JOIN topics AS topic ON topic.course_id = syncing_course_id AND topic.name = src.data->>'topic'
    WHERE dest.id = (name_to_id_map->>src.qid)::bigint
        AND src.source_course_uuid IS NOT NULL
        AND NULLIF(src.errors, '') IS NULL;

    -- Internal consistency checks to ensure that dest (questions) and
    -- src (disk_questions) are in fact synchronized.

    SELECT string_agg(src.qid, ', ')
    INTO missing_dest_qids
    FROM disk_questions AS src
    WHERE src.qid NOT IN (SELECT dest.qid FROM questions AS dest WHERE dest.course_id = syncing_course_id AND dest.deleted_at IS NULL);
    IF (missing_dest_qids IS NOT NULL) THEN
        RAISE EXCEPTION 'Assertion failure: QIDs on disk but not synced to DB: %', missing_dest_qids;
    END IF;

    SELECT string_agg(dest.qid, ', ')
    INTO missing_src_qids
    FROM questions AS dest
    WHERE sync_mode = 'full' AND dest.course_id = syncing_course_id AND dest.deleted_at IS NULL AND dest.qid NOT IN (SELECT src.qid FROM disk_questions AS src);
    IF (missing_src_qids IS NOT NULL) THEN
        RAISE EXCEPTION 'Assertion failure: QIDs in DB but not on disk: %', missing_src_qids;
    END IF;

    SELECT string_agg(src.qid, ', ')
    INTO mismatched_uuid_qids
    FROM disk_questions AS src JOIN questions AS dest ON (dest.course_id = syncing_course_id AND dest.qid = src.qid AND dest.deleted_at IS NULL)
    WHERE NOT (src.uuid = dest.uuid OR src.uuid IS NULL);
    IF (mismatched_uuid_qids IS NOT NULL) THEN
        RAISE EXCEPTION 'Assertion failure: QIDs on disk with mismatched UUIDs in DB: %', mismatched_uuid_qids;
    END IF;

    -- At this point, there will be exactly one non-deleted row for all qids
    -- that we loaded from disk. It is now safe to update all those rows with
    -- the new information from disk (if we have any).

    -- Update complete information for authored questions without errors
    UPDATE questions AS dest
    SET
        directory = src.qid,
        type = (src.data->>'type')::enum_question_type,
        title = src.data->>'title',
        authors = jsonb_array_to_text_array(src.data->'authors'),
        options = (src.data->'options')::JSONB,
        client_files = jsonb_array_to_text_array(src.data->'client_files'),
        partial_credit = (src.data->>'partial_credit')::boolean,
        grading_method = (src.data->>'grading_method')::enum_grading_method,
        single_variant = (src.data->>'single_variant')::boolean,
        draft = (src.data->>'draft')::boolean,
        show_correct_answer = (src.data->>'show_correct_answer')::boolean,
        template_directory = src.data->>'template_directory',
        topic_id = aggregates.topic_id,
        share_publicly = (src.data->>'share_publicly')::boolean,
        share_source_publicly = (src.data->>'share_source_publicly')::boolean,
        json_comment = (src.data->'comment'),
        external_grading_image = src.data->>'external_grading_image',
        external_grading_files = jsonb_array_to_text_array(src.data->'external_grading_files'),
        external_grading_entrypoint = src.data->>'external_grading_entrypoint',
        external_grading_timeout = (src.data->>'external_grading_timeout')::integer,
        external_grading_enable_networking = (src.data->>'external_grading_enable_networking')::boolean,
        external_grading_environment = (src.data->>'external_grading_environment')::jsonb,
        json_external_grading_comment = (src.data->'external_grading_comment'),
        dependencies = (src.data->>'dependencies')::jsonb,
        workspace_image = src.data->>'workspace_image',
        workspace_port = (src.data->>'workspace_port')::integer,
        workspace_args = src.data->>'workspace_args',
        workspace_home = src.data->>'workspace_home',
        workspace_graded_files = jsonb_array_to_text_array(src.data->'workspace_graded_files'),
        workspace_url_rewrite = (src.data->>'workspace_url_rewrite')::boolean,
        workspace_enable_networking = (src.data->>'workspace_enable_networking')::boolean,
        workspace_environment = (src.data->>'workspace_environment')::jsonb,
        json_workspace_comment = (src.data->'workspace_comment'),
        preferences_schema = (src.data->'preferences_schema'),
        sync_errors = NULL,
        sync_warnings = src.warnings
    FROM
        disk_questions AS src,
        -- Aggregates are not allowed in UPDATE clauses, so we need to do them in a
        -- subquery here
        (
            SELECT
                qid,
                (COALESCE((SELECT id FROM topics WHERE name = src.data->>'topic' AND course_id = syncing_course_id), NULL)) AS topic_id
            FROM disk_questions AS src
        ) AS aggregates
    WHERE
        dest.qid = src.qid
        AND dest.deleted_at IS NULL
        AND dest.qid = aggregates.qid
        AND src.source_course_uuid IS NULL
        AND dest.course_id = syncing_course_id
        AND (src.errors IS NULL OR src.errors = '');

    IF sync_mode != 'metadata' THEN
        -- Ensure that all questions have numbers
        WITH
        questions_needing_numbers AS (
            SELECT id, row_number() OVER (ORDER BY id) AS index
            FROM questions
            WHERE
                number IS NULL
                AND course_id = syncing_course_id
                AND (sync_mode = 'full' OR id IN (SELECT value::bigint FROM jsonb_each_text(name_to_id_map)))
        ),
        course_question_count AS (
            SELECT COUNT(*) AS total
            FROM questions
            WHERE course_id = syncing_course_id
        ),
        available_numbers AS (
            SELECT gs.number
            FROM
              -- 3-digit numbers are used if the number of questions allows for
              -- enough unique 3-digit numbers with reasonable gaps.
              generate_series(100, GREATEST(999, 101 + 2 * (SELECT total FROM course_question_count))) AS gs (number)
              -- Using anti-join pattern instead of EXCEPT to give Postgres more freedom to optimize the query and potentially reduce resource utilization.
              LEFT JOIN questions AS q ON (q.course_id = syncing_course_id AND q.number = gs.number)
            WHERE q.number IS NULL
        ),
        new_numbers AS (
            SELECT
              row_number() OVER (ORDER BY random()) AS index,
              number
            FROM available_numbers
            LIMIT (SELECT COUNT(*) FROM questions_needing_numbers)
        ),
        questions_with_new_numbers AS (
            -- use row_number() as the matching key for the join
            SELECT qnn.id, nn.number
            FROM questions_needing_numbers AS qnn
            JOIN new_numbers AS nn ON (qnn.index = nn.index)
        )
        UPDATE questions AS q
        SET number = qwnn.number
        FROM questions_with_new_numbers AS qwnn
        WHERE q.id = qwnn.id;
    END IF;

    SELECT ARRAY(
        SELECT qid FROM questions
        WHERE course_id = syncing_course_id AND deleted_at IS NULL AND linked_source_course_uuid IS NOT NULL
    ) INTO linked_qids;
END;
$$ LANGUAGE plpgsql VOLATILE;
