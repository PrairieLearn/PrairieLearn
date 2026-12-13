-- BLOCK select_active_for_user
SELECT
  *
FROM
  course_agent_limit_overrides
WHERE
  user_id = $user_id
  AND (
    expires_at IS NULL
    OR expires_at > $now
  );

-- BLOCK upsert_override
INSERT INTO
  course_agent_limit_overrides (
    user_id,
    multiplier,
    reason,
    expires_at,
    updated_at
  )
VALUES
  (
    $user_id,
    $multiplier,
    $reason,
    $expires_at,
    now()
  )
ON CONFLICT (user_id) DO UPDATE
SET
  multiplier = EXCLUDED.multiplier,
  reason = EXCLUDED.reason,
  expires_at = EXCLUDED.expires_at,
  updated_at = now()
RETURNING
  *;

-- BLOCK delete_override
DELETE FROM course_agent_limit_overrides
WHERE
  user_id = $user_id;
