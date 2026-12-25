ALTER TABLE enrollments
ADD CONSTRAINT enrollments_removed_by_roster_only_if_removed CHECK (
  NOT removed_by_roster
  OR status = 'removed'
) NOT VALID;
