-- This is a synchronous migration that renames the `alternative_groups` table to `alternative_pools`.
-- We typically don't do this, but in this case, we will do it during a downtime window.
ALTER TABLE alternative_groups
RENAME TO alternative_pools;

ALTER SEQUENCE alternative_groups_id_seq
RENAME TO alternative_pools_id_seq;

ALTER INDEX alternative_groups_pkey
RENAME TO alternative_pools_pkey;

ALTER INDEX alternative_groups_assessment_id_number_key
RENAME TO alternative_pools_assessment_id_number_key;

ALTER TABLE alternative_pools
RENAME CONSTRAINT alternative_groups_assessment_id_fkey TO alternative_pools_assessment_id_fkey;

ALTER TABLE alternative_pools
RENAME CONSTRAINT alternative_groups_zone_id_fkey TO alternative_pools_zone_id_fkey;

ALTER TABLE assessment_questions
RENAME COLUMN alternative_group_id TO alternative_pool_id;

ALTER TABLE assessment_questions
RENAME COLUMN number_in_alternative_group TO number_in_alternative_pool;

ALTER INDEX assessment_questions_alternative_group_id_idx
RENAME TO assessment_questions_alternative_pool_id_idx;

ALTER TABLE assessment_questions
RENAME CONSTRAINT assessment_questions_alternative_group_id_fkey TO assessment_questions_alternative_pool_id_fkey;
