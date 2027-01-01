-- BLOCK insert_question_bootstrap_token
INSERT INTO
  question_bootstrap_tokens (
    token_hash,
    variant_id,
    session_id,
    authorization_cookies,
    document_path,
    expires_at
  )
VALUES
  (
    $token_hash,
    $variant_id,
    $session_id,
    $authorization_cookies::jsonb,
    $document_path,
    now() + interval '1 minute'
  );

-- BLOCK consume_question_bootstrap_token
DELETE FROM question_bootstrap_tokens
WHERE
  token_hash = $token_hash
  AND variant_id = $variant_id
  AND expires_at > now()
RETURNING
  *;

-- BLOCK delete_expired_question_bootstrap_tokens
DELETE FROM question_bootstrap_tokens
WHERE
  expires_at <= now();
