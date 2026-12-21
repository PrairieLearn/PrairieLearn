-- prairielearn:migrations NO TRANSACTION
-- Earlier development builds restricted a course to one link per source.
DROP INDEX CONCURRENTLY IF EXISTS questions_course_id_linked_source_key;
