CREATE TABLE question_bootstrap_tokens (
  id bigserial PRIMARY KEY,
  token_hash text NOT NULL UNIQUE,
  variant_id bigint NOT NULL REFERENCES variants ON UPDATE CASCADE ON DELETE CASCADE,
  session_id text NOT NULL,
  authorization_cookies jsonb NOT NULL,
  document_path text NOT NULL,
  expires_at timestamptz NOT NULL
);

CREATE INDEX question_bootstrap_tokens_expires_at_idx ON question_bootstrap_tokens (expires_at);

CREATE INDEX question_bootstrap_tokens_variant_id_idx ON question_bootstrap_tokens (variant_id);
