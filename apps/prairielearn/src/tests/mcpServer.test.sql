-- BLOCK age_consumed_record
UPDATE oauth_records
SET
  consumed_at = consumed_at - interval '2 minutes'
WHERE
  model = $model
  AND id = $id;
