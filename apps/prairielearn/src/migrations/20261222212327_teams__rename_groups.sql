-- Run during downtime. Older application versions still use the team table and column names.
ALTER TABLE teams
RENAME TO groups;

ALTER SEQUENCE teams_id_seq
RENAME TO groups_id_seq;

ALTER TABLE groups
RENAME COLUMN team_config_id TO group_config_id;

ALTER INDEX unique_team_name
RENAME TO unique_group_name;

ALTER INDEX teams_pkey
RENAME TO groups_pkey;

ALTER INDEX teams_course_instance_id_key
RENAME TO groups_course_instance_id_key;

ALTER INDEX teams_team_config_id_key
RENAME TO groups_group_config_id_key;

ALTER TABLE groups
RENAME CONSTRAINT teams_course_instance_id_fkey TO groups_course_instance_id_fkey;

ALTER TABLE groups
RENAME CONSTRAINT teams_team_config_id_fkey TO groups_group_config_id_fkey;

ALTER TABLE team_configs
RENAME TO group_configs;

ALTER SEQUENCE team_configs_id_seq
RENAME TO group_configs_id_seq;

ALTER INDEX team_configs_pkey
RENAME TO group_configs_pkey;

ALTER INDEX team_configs_assessment_id_key
RENAME TO group_configs_assessment_id_key;

ALTER INDEX team_configs_course_instance_id_key
RENAME TO group_configs_course_instance_id_key;

ALTER TABLE group_configs
RENAME CONSTRAINT team_configs_assessment_id_fkey TO group_configs_assessment_id_fkey;

ALTER TABLE group_configs
RENAME CONSTRAINT team_configs_course_instance_id_fkey TO group_configs_course_instance_id_fkey;

ALTER TABLE team_users
RENAME TO group_users;

ALTER TABLE group_users
RENAME COLUMN team_config_id TO group_config_id;

ALTER TABLE group_users
RENAME COLUMN team_id TO group_id;

ALTER INDEX team_users_pkey
RENAME TO group_users_pkey;

ALTER INDEX team_users_user_id_team_config_id_key
RENAME TO group_users_user_id_group_config_id_key;

ALTER TABLE group_users
RENAME CONSTRAINT team_users_team_config_id_fkey TO group_users_group_config_id_fkey;

ALTER TABLE group_users
RENAME CONSTRAINT team_users_team_id_fkey TO group_users_group_id_fkey;

ALTER TABLE group_users
RENAME CONSTRAINT team_users_user_id_fkey TO group_users_user_id_fkey;

ALTER TABLE team_roles
RENAME TO group_roles;

ALTER SEQUENCE team_roles_id_seq
RENAME TO group_roles_id_seq;

ALTER INDEX team_roles_pkey
RENAME TO group_roles_pkey;

ALTER INDEX team_roles_role_name_assessment_id_key
RENAME TO group_roles_role_name_assessment_id_key;

ALTER TABLE group_roles
RENAME CONSTRAINT team_roles_assessment_id_fkey TO group_roles_assessment_id_fkey;

ALTER TABLE team_user_roles
RENAME TO group_user_roles;

ALTER SEQUENCE team_user_roles_id_seq
RENAME TO group_user_roles_id_seq;

ALTER TABLE group_user_roles
RENAME COLUMN team_id TO group_id;

ALTER TABLE group_user_roles
RENAME COLUMN team_role_id TO group_role_id;

ALTER INDEX team_user_roles_pkey
RENAME TO group_user_roles_pkey;

ALTER INDEX team_user_roles_team_id_user_id_team_role_id_key
RENAME TO group_user_roles_group_id_user_id_group_role_id_key;

ALTER TABLE group_user_roles
RENAME CONSTRAINT team_user_roles_team_id_fkey TO group_user_roles_group_id_fkey;

ALTER TABLE group_user_roles
RENAME CONSTRAINT team_user_roles_team_id_user_id_fkey TO group_user_roles_group_id_user_id_fkey;

ALTER TABLE group_user_roles
RENAME CONSTRAINT team_user_roles_team_role_id_fkey TO group_user_roles_group_role_id_fkey;

ALTER TABLE group_user_roles
RENAME CONSTRAINT team_user_roles_user_id_fkey TO group_user_roles_user_id_fkey;

ALTER TABLE team_logs
RENAME TO group_logs;

ALTER SEQUENCE team_logs_id_seq
RENAME TO group_logs_id_seq;

ALTER TABLE group_logs
RENAME COLUMN team_id TO group_id;

ALTER INDEX team_logs_pkey
RENAME TO group_logs_pkey;

ALTER INDEX team_logs_team_id_idx
RENAME TO group_logs_group_id_idx;

ALTER INDEX team_logs_user_id_idx
RENAME TO group_logs_user_id_idx;

ALTER TABLE last_accesses
RENAME COLUMN team_id TO group_id;

ALTER TABLE last_accesses
RENAME CONSTRAINT user_team_xor TO user_group_xor;

ALTER INDEX last_accesses_team_id_key
RENAME TO last_accesses_group_id_key;

ALTER TABLE last_accesses
RENAME CONSTRAINT last_accesses_team_id_fkey TO last_accesses_group_id_fkey;

ALTER TABLE audit_events
RENAME COLUMN team_id TO group_id;

ALTER TABLE audit_events
RENAME CONSTRAINT audit_events_team_id_fkey TO audit_events_group_id_fkey;

ALTER TABLE audit_logs
RENAME COLUMN team_id TO group_id;

ALTER TABLE assessments
RENAME COLUMN team_work TO group_work;

ALTER TABLE assessment_instances
RENAME COLUMN team_id TO group_id;

ALTER TABLE assessment_instances
RENAME CONSTRAINT user_team_xor TO user_group_xor;

ALTER TABLE assessment_instances
RENAME CONSTRAINT assessment_instances_team_id_fkey TO assessment_instances_group_id_fkey;

ALTER INDEX assessment_instances_assessment_id_team_id_number_key
RENAME TO assessment_instances_assessment_id_group_id_number_key;

ALTER TABLE variants
RENAME COLUMN team_id TO group_id;

ALTER TABLE variants
RENAME CONSTRAINT user_team_xor TO user_group_xor;

ALTER TABLE variants
RENAME CONSTRAINT variants_team_id_fkey TO variants_group_id_fkey;

ALTER TABLE assessment_question_role_permissions
RENAME COLUMN team_role_id TO group_role_id;

ALTER INDEX assessment_question_role_permissions_team_role_id_key
RENAME TO assessment_question_role_permissions_group_role_id_key;

ALTER TABLE assessment_question_role_permissions
RENAME CONSTRAINT assessment_question_role_permissions_team_role_id_fkey TO assessment_question_role_permissions_group_role_id_fkey;
