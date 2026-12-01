CREATE FUNCTION sync_assessment_groups(
    target_assessment_id bigint,
    target_course_instance_id bigint,
    assessment_data jsonb
) RETURNS void
AS $$
DECLARE
    group_role JSONB;
    new_group_role_names text[] := ARRAY[]::text[];
    new_group_role_name text;
BEGIN
    UPDATE assessments
    SET
        group_work = (assessment_data->>'group_work')::boolean,
        json_can_view = ARRAY(SELECT * FROM JSONB_ARRAY_ELEMENTS_TEXT(assessment_data->'json_can_view')),
        json_can_submit = ARRAY(SELECT * FROM JSONB_ARRAY_ELEMENTS_TEXT(assessment_data->'json_can_submit'))
    WHERE id = target_assessment_id;

    -- if it is a group work try to insert a group_config
    IF (assessment_data->>'group_work')::boolean THEN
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
            target_course_instance_id,
            target_assessment_id,
            (assessment_data->>'group_max_size')::bigint,
            (assessment_data->>'group_min_size')::bigint,
            (assessment_data->>'student_group_create')::boolean,
            (assessment_data->>'student_group_choose_name')::boolean,
            (assessment_data->>'student_group_join')::boolean,
            (assessment_data->>'student_group_leave')::boolean,
            (assessment_data->>'has_roles')::boolean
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
        FOR group_role IN SELECT * FROM JSONB_ARRAY_ELEMENTS(assessment_data->'groupRoles') LOOP
            INSERT INTO group_roles (
                role_name,
                assessment_id,
                minimum,
                maximum,
                can_assign_roles
            ) VALUES (
                (group_role->>'role_name'),
                target_assessment_id,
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
            assessment_id = target_assessment_id
            AND role_name != ALL (new_group_role_names);

    ELSE
        UPDATE group_configs
        SET deleted_at = now()
        WHERE assessment_id = target_assessment_id;
    END IF;

END;
$$ LANGUAGE plpgsql VOLATILE;
