ALTER TABLE enrollments
-- squawk-ignore constraint-missing-not-valid, disallowed-unique-constraint
ADD CONSTRAINT enrollments_lti13_ciid_sub_course_instance_id_key UNIQUE USING INDEX enrollments_lti13_ciid_sub_course_instance_id_idx;
