-- Rubric items can be organized into nested groups (#6861). Groups and items
-- live in the same table: `number` stays rubric-wide and is assigned in
-- depth-first (pre-order) order, so `ORDER BY number` yields the tree ready
-- for a single stack-based traversal. `parent_id` records the parent group
-- for integrity checks.
ALTER TABLE rubric_items
ADD COLUMN parent_id BIGINT;

ALTER TABLE rubric_items
ADD COLUMN is_group BOOLEAN NOT NULL DEFAULT FALSE;

-- How many of a group's items a grader can select. NULL means any number.
CREATE TYPE enum_rubric_item_selection_rule AS ENUM('up_to_one', 'exactly_one', 'at_least_one');

ALTER TABLE rubric_items
ADD COLUMN selection_rule enum_rubric_item_selection_rule;

ALTER TABLE rubric_items
ADD CONSTRAINT rubric_items_parent_id_fkey FOREIGN KEY (parent_id) REFERENCES rubric_items (id) ON UPDATE CASCADE ON DELETE CASCADE NOT VALID;

-- Groups carry no points or key binding; selection rules are only allowed on
-- groups.
ALTER TABLE rubric_items
ADD CONSTRAINT rubric_items_group_fields_check CHECK (
  (
    (
      is_group
      AND points = 0
      AND key_binding IS NULL
    )
    OR (
      NOT is_group
      AND selection_rule IS NULL
    )
  )
  AND (
    parent_id IS NULL
    OR parent_id <> id
  )
) NOT VALID;
