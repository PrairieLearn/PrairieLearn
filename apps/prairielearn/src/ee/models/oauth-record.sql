-- BLOCK upsert_oauth_record
INSERT INTO
  oauth_records (
    model,
    id,
    payload,
    grant_id,
    session_uid,
    user_id,
    expires_at
  )
VALUES
  (
    $model,
    $id,
    $payload,
    $grant_id,
    $session_uid,
    $user_id,
    $expires_at
  )
ON CONFLICT (model, id) DO UPDATE
SET
  payload = excluded.payload,
  grant_id = excluded.grant_id,
  session_uid = excluded.session_uid,
  user_id = excluded.user_id,
  expires_at = excluded.expires_at;

-- BLOCK lock_oauth_grant
SELECT
  1
FROM
  oauth_records
WHERE
  model = 'Grant'
  AND id = $grant_id
FOR UPDATE;

-- BLOCK upsert_refresh_token
WITH
  deleted_superseded AS (
    DELETE FROM oauth_records
    WHERE
      model = 'RefreshToken'
      AND grant_id = $grant_id
      AND consumed_at IS NULL
      AND id <> $id
  )
INSERT INTO
  oauth_records (
    model,
    id,
    payload,
    grant_id,
    session_uid,
    user_id,
    expires_at
  )
VALUES
  (
    'RefreshToken',
    $id,
    $payload,
    $grant_id,
    $session_uid,
    $user_id,
    $expires_at
  )
ON CONFLICT (model, id) DO UPDATE
SET
  payload = excluded.payload,
  grant_id = excluded.grant_id,
  session_uid = excluded.session_uid,
  user_id = excluded.user_id,
  expires_at = excluded.expires_at;

-- BLOCK select_oauth_record
SELECT
  *
FROM
  oauth_records
WHERE
  model = $model
  AND id = $id
  AND expires_at > now();

-- BLOCK select_oauth_record_by_session_uid
SELECT
  *
FROM
  oauth_records
WHERE
  model = $model
  AND session_uid = $session_uid
  AND expires_at > now();

-- BLOCK consume_oauth_record
UPDATE oauth_records
SET
  consumed_at = coalesce(consumed_at, now())
WHERE
  model = $model
  AND id = $id
  AND (
    consumed_at IS NULL
    OR (
      $reuse_grace_seconds > 0
      AND consumed_at > now() - make_interval(secs => $reuse_grace_seconds)
    )
  );

-- BLOCK consume_refresh_token
WITH
  consumed AS (
    UPDATE oauth_records
    SET
      consumed_at = coalesce(consumed_at, now())
    WHERE
      model = 'RefreshToken'
      AND id = $id
      AND expires_at > now()
      AND (
        consumed_at IS NULL
        OR consumed_at > now() - make_interval(secs => $reuse_grace_seconds)
      )
    RETURNING
      id,
      grant_id
  ),
  burned_older AS (
    UPDATE oauth_records
    SET
      consumed_at = to_timestamp(1)
    WHERE
      model = 'RefreshToken'
      AND grant_id IN (
        SELECT
          grant_id
        FROM
          consumed
      )
      AND id <> $id
      AND consumed_at IS NOT NULL
      AND consumed_at <> to_timestamp(1)
  )
SELECT
  id
FROM
  consumed;

-- BLOCK delete_oauth_record
DELETE FROM oauth_records
WHERE
  model = $model
  AND id = $id;

-- BLOCK delete_oauth_records_by_grant_id
DELETE FROM oauth_records
WHERE
  model = $model
  AND grant_id = $grant_id;

-- BLOCK delete_oauth_grant
DELETE FROM oauth_records
WHERE
  (
    model = 'Grant'
    AND id = $grant_id
  )
  OR grant_id = $grant_id;

-- BLOCK select_oauth_grants_for_user
SELECT
  *
FROM
  oauth_records
WHERE
  model = 'Grant'
  AND user_id = $user_id
  AND expires_at > now()
  AND EXISTS (
    SELECT
      1
    FROM
      oauth_records AS tok
    WHERE
      tok.grant_id = oauth_records.id
      AND tok.model IN (
        'AccessToken',
        'RefreshToken',
        'AuthorizationCode'
      )
      AND tok.expires_at > now()
      AND (
        tok.model <> 'RefreshToken'
        OR tok.consumed_at IS NULL
      )
  )
ORDER BY
  payload -> 'iat' DESC,
  id;

-- BLOCK update_oauth_grant_client_name
UPDATE oauth_records
SET
  client_name = $client_name
WHERE
  model = 'Grant'
  AND id = $id;

-- BLOCK delete_expired_oauth_records
DELETE FROM oauth_records
WHERE
  expires_at < now()
  OR (
    model = 'Grant'
    AND (payload ->> 'iat')::bigint < extract(
      epoch
      FROM
        now() - interval '10 minutes'
    )
    AND NOT EXISTS (
      SELECT
        1
      FROM
        oauth_records AS tok
      WHERE
        tok.grant_id = oauth_records.id
        AND tok.model IN (
          'AccessToken',
          'RefreshToken',
          'AuthorizationCode'
        )
        AND tok.expires_at > now()
        AND (
          tok.model <> 'RefreshToken'
          OR tok.consumed_at IS NULL
        )
    )
  );

-- BLOCK delete_oauth_grant_for_user
WITH
  deleted_grant AS (
    DELETE FROM oauth_records
    WHERE
      model = 'Grant'
      AND id = $id
      AND user_id = $user_id
    RETURNING
      id
  ),
  deleted_tokens AS (
    DELETE FROM oauth_records
    WHERE
      grant_id IN (
        SELECT
          id
        FROM
          deleted_grant
      )
  )
SELECT
  id
FROM
  deleted_grant;
