-- BLOCK age_consumed_record
UPDATE oauth_records
SET
  consumed_at = consumed_at - interval '2 minutes'
WHERE
  model = $model
  AND id = $id;

-- BLOCK expire_oauth_record
UPDATE oauth_records
SET
  expires_at = now() - interval '1 minute'
WHERE
  model = $model
  AND id = $id;
