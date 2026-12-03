-- BLOCK insert_administrator
INSERT INTO
  administrators (user_id)
VALUES
  ($user_id);

-- BLOCK delete_administrator
DELETE FROM administrators
WHERE
  user_id = $user_id;
