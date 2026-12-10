-- BLOCK insert_preview_variant
INSERT INTO
  variants (
    question_id,
    course_id,
    authn_user_id,
    user_id,
    variant_seed,
    params,
    true_answer,
    options
  )
SELECT
  q.id,
  q.course_id,
  $user_id AS authn_user_id,
  $user_id,
  'seed',
  '{}',
  '{}',
  '{}'
FROM
  questions AS q
WHERE
  q.course_id = 1
  AND q.qid = 'addNumbers'
RETURNING
  id;

-- BLOCK select_issue_audit_logs
SELECT
  al.authn_user_id,
  al.old_state,
  al.new_state
FROM
  audit_logs AS al
WHERE
  al.table_name = 'issues'
  AND al.row_id = $issue_id
ORDER BY
  al.id;
