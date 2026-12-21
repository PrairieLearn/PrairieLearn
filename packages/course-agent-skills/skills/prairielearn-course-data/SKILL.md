---
name: prairielearn-course-data
description: Analyze this course's students and their results in PrairieLearn, such as attempts, scores, submissions, enrollments, student labels, extensions, and reported issues, with `list_course_datasets` and `get_course_data`. Use for any question about how students did, about one student, or about issues on questions.
---

# Course data

Course files hold the course's content and configuration, such as its assessments, their questions and points, and dates. Students' results, such as attempts, scores, and submissions, are in course data instead.

## Workflow

1. Find the course instance, assessment, or question in the course files first, then filter course data by its directory name (`course_instance_short_name`, `assessment_tid`, or `qid`). The IDs in the path of the page the instructor is viewing, such as `course_instance/106` or `assessment/2910`, are the IDs in course data.
2. Run `list_course_datasets` to see the datasets and their columns, then download what you need with `get_course_data`, selecting only the columns you need.
3. Analyze the rows with the tools you have, such as Python with pandas and numpy where available. Downloads can be large, so compute what you need from them, such as counts or averages, rather than reading every row.
4. Say which data and filters each answer is based on.

## Students

Fetch `students` for the course instance and match name (“Last, First” or “First Last”), UID, UIN, or email across the rows rather than filtering `name` with `eq`. Ask for clarification only for missing or ambiguous matches.

An invitation with a null `user_id` has never joined and has no work; never match on a null `user_id`. Otherwise use `user_id` for individual work, `team_members` (current members only: `user_id` → `team_id`) or `submitted_by_user_id` on `submissions` for team work, and `enrollment_id` for labels and extensions. If you already have a student or attempt URL, use `enrollment/<enrollment_id>` or `assessment_instance/<id>` directly.
