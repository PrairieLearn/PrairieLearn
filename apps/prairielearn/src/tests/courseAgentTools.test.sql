-- BLOCK insert_administrator
INSERT INTO
  administrators (user_id)
VALUES
  ($user_id);

-- BLOCK set_team_config_deleted_at
UPDATE team_configs
SET
  deleted_at = $deleted_at
WHERE
  assessment_id = $assessment_id;
