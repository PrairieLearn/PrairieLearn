SET
  LOCAL lock_timeout = '5s';

ALTER TABLE submissions
ADD COLUMN recovered_from_user_id BIGINT;
