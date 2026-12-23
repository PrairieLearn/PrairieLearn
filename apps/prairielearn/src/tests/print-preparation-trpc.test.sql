-- BLOCK age_print_export
UPDATE print_exports
SET
  created_at = CURRENT_TIMESTAMP - $age::interval
WHERE
  id = $print_export_id;

-- BLOCK fail_pending_print_exports
UPDATE print_exports
SET
  status = 'failed',
  failure_message = 'Test cleanup'
WHERE
  status = 'pending';

-- BLOCK select_print_export_by_filename
SELECT
  status,
  failure_message
FROM
  print_exports
WHERE
  filename = $filename;

-- BLOCK set_static_assessment
WITH
  updated_assessment AS (
    UPDATE assessments
    SET
      shuffle_questions = FALSE
    WHERE
      id = $assessment_id
  )
UPDATE questions AS q
SET
  single_variant = TRUE
FROM
  assessment_questions AS aq
WHERE
  aq.question_id = q.id
  AND aq.assessment_id = $assessment_id;

-- BLOCK enable_shuffle
UPDATE assessments
SET
  shuffle_questions = TRUE
WHERE
  id = $assessment_id;

-- BLOCK enable_zone_selection
WITH
  combined_zone AS (
    UPDATE alternative_groups
    SET
      zone_id = (
        SELECT
          min(id)
        FROM
          zones
        WHERE
          assessment_id = $assessment_id
      )
    WHERE
      assessment_id = $assessment_id
  )
UPDATE zones
SET
  number_choose = 1
WHERE
  assessment_id = $assessment_id;

-- BLOCK enable_alternative_selection
WITH
  combined_group AS (
    UPDATE assessment_questions
    SET
      alternative_group_id = (
        SELECT
          min(id)
        FROM
          alternative_groups
        WHERE
          assessment_id = $assessment_id
      )
    WHERE
      assessment_id = $assessment_id
  )
UPDATE alternative_groups
SET
  number_choose = 1
WHERE
  assessment_id = $assessment_id;

-- BLOCK set_shuffle_questions
UPDATE assessments
SET
  shuffle_questions = $shuffle_questions
WHERE
  id = $assessment_id;

-- BLOCK choose_all_questions
WITH
  updated_zones AS (
    UPDATE zones
    SET
      number_choose = $number_choose
    WHERE
      assessment_id = $assessment_id
  )
UPDATE alternative_groups
SET
  number_choose = $number_choose
WHERE
  assessment_id = $assessment_id;

-- BLOCK change_source_question
UPDATE assessment_questions
SET
  deleted_at = now(),
  max_points = max_points + 10
WHERE
  id = $assessment_question_id;

-- BLOCK restore_source_question
UPDATE assessment_questions
SET
  deleted_at = $deleted_at,
  max_points = $max_points
WHERE
  id = $assessment_question_id;

-- BLOCK set_group_work
UPDATE assessments
SET
  group_work = $group_work
WHERE
  id = $assessment_id;

-- BLOCK set_print_form_question_broken
UPDATE variants
SET
  broken_at = CASE
    WHEN $broken THEN now()
    ELSE NULL
  END
WHERE
  id = (
    SELECT
      variant_id
    FROM
      print_form_questions
    WHERE
      print_form_id = $print_form_id
    ORDER BY
      position
    LIMIT
      1
  );

-- BLOCK select_print_form_variant_data
SELECT
  pfq.assessment_question_id,
  pfq.position,
  pfq.question_number,
  pfq.max_points,
  pfq.variant_id,
  v.variant_seed,
  v.params,
  v.true_answer
FROM
  print_form_questions AS pfq
  JOIN variants AS v ON v.id = pfq.variant_id
WHERE
  pfq.print_form_id = $print_form_id
ORDER BY
  pfq.position;
