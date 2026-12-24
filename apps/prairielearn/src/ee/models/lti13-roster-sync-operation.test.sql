-- BLOCK update_roster
UPDATE lti13_roster_sync_operations
SET
  roster = $roster
WHERE
  id = $id;
