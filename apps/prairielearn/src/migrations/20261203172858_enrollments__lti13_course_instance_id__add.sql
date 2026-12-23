-- This replaces pending_lti13_course_instance_id. Unlike the pending fields, it
-- records which LTI link an enrollment came from and is kept after the student
-- accepts. Deleting a link must not cascade to enrollments, since a student
-- who joined may have done work; the application deletes only the link's
-- never-joined pending invitations and clears the link on the rest. The old
-- column is retained for rolling-deploy compatibility and can be dropped later.
ALTER TABLE enrollments
ADD COLUMN lti13_course_instance_id BIGINT;

ALTER TABLE enrollments
ADD CONSTRAINT enrollments_lti13_course_instance_id_fkey FOREIGN KEY (lti13_course_instance_id) REFERENCES lti13_course_instances (id) ON UPDATE CASCADE NOT VALID;

-- The old pair constraint would reject a pending LTI `sub` without the old
-- column. Nothing has written either column yet.
ALTER TABLE enrollments
DROP CONSTRAINT enrollments_lti13_sub_course_instance_id_pair;

-- A pending LTI invitation is identified by its link and `sub` together. Once
-- the enrollment is bound to a user, `sub` is cleared but the link stays.
ALTER TABLE enrollments
ADD CONSTRAINT enrollments_lti13_sub_course_instance_id_pair CHECK (
  user_id IS NOT NULL
  OR (pending_lti13_sub IS NULL) = (lti13_course_instance_id IS NULL)
) NOT VALID;
