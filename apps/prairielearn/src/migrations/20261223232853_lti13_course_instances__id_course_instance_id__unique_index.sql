-- prairielearn:migrations NO TRANSACTION
-- Lets other tables reference a link together with its course instance.
-- Intentionally omit IF NOT EXISTS so a failed concurrent build's invalid index is not silently accepted.
-- squawk-ignore prefer-robust-stmts
CREATE UNIQUE INDEX CONCURRENTLY lti13_course_instances_id_course_instance_id_idx ON lti13_course_instances (id, course_instance_id);
