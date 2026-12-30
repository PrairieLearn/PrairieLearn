CREATE TYPE enum_lti13_roster_sync_operation_status AS ENUM('pending', 'applied', 'invalidated', 'failed');

CREATE TABLE IF NOT EXISTS lti13_roster_sync_operations (
  id bigserial PRIMARY KEY,
  course_instance_id bigint NOT NULL REFERENCES course_instances ON UPDATE CASCADE ON DELETE CASCADE,
  -- The link the roster is fetched from. Deleting it deletes its operation history.
  lti13_course_instance_id bigint NOT NULL,
  created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  -- Null means the operation is automatic, so this must not be ON DELETE SET NULL.
  created_by bigint REFERENCES users ON UPDATE CASCADE ON DELETE CASCADE,
  status enum_lti13_roster_sync_operation_status NOT NULL,
  -- The filtered and validated roster that is reviewed and applied. Null while an automatic
  -- operation is still fetching it. Manual operations are only inserted after the fetch.
  roster jsonb,
  -- The LMS's raw responses, kept for debugging.
  roster_data jsonb,
  -- Which of the proposed changes the instructor chose to apply.
  review_decisions jsonb,
  -- Includes the course instance so that an operation can't use another course instance's link.
  CONSTRAINT lti13_roster_sync_operations_lti13_course_instance_id_fkey FOREIGN KEY (lti13_course_instance_id, course_instance_id) REFERENCES lti13_course_instances (id, course_instance_id) ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT lti13_roster_sync_operations_pending_manual_has_roster CHECK (
    status <> 'pending'
    OR created_by IS NULL
    OR roster IS NOT NULL
  )
);

CREATE INDEX IF NOT EXISTS lti13_roster_sync_operations_course_instance_id_idx ON lti13_roster_sync_operations (course_instance_id);

CREATE INDEX IF NOT EXISTS lti13_roster_sync_operations_lti13_course_instance_id_idx ON lti13_roster_sync_operations (lti13_course_instance_id);

CREATE INDEX IF NOT EXISTS lti13_roster_sync_operations_created_by_idx ON lti13_roster_sync_operations (created_by);
