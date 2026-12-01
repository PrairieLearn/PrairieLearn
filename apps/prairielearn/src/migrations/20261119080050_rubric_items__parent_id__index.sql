-- prairielearn:migrations NO TRANSACTION
-- Lets ON DELETE CASCADE from a parent group find its children without
-- scanning the table. Built concurrently so the scan doesn't block writes.
-- Intentionally fail if a previous concurrent build left an invalid index.
-- squawk-ignore prefer-robust-stmts
CREATE INDEX CONCURRENTLY rubric_items_parent_id_idx ON rubric_items (parent_id)
WHERE
  parent_id IS NOT NULL;
