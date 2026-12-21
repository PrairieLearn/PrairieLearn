---
name: prairielearn-course-data
description: Analyze this course's students and their results in PrairieLearn, such as attempts, scores, submissions, enrollments, student labels, extensions, and reported issues, with `list_course_datasets` and `get_course_data`. Use for any question about how students did, about one student, or about issues on questions.
---

# Course data

Course files hold the course's content and configuration, such as its assessments, their questions and points, and dates. Students' results, such as attempts, scores, and submissions, are in course data instead.

## Workflow

1. Find the course instance, assessment, or question in the course files first, then filter course data by its directory name. Use `short_name` in `course_instances` and `assessments`, `course_instance_short_name` and `assessment_short_name` in related datasets, and `qid` for questions. The IDs in the path of the page the instructor is viewing, such as `course_instance/106` or `assessment/2910`, are the IDs in course data.
2. Run `list_course_datasets` to see the datasets and their columns, then download what you need with `get_course_data`, selecting only the columns you need.
3. Analyze the rows with the tools you have, such as Python with pandas and numpy where available. Downloads can be large, so compute what you need from them, such as counts or averages, rather than reading every row.
4. Say which data and filters each answer is based on.

## Students

Course data identifies students and staff only by IDs, never by name, UID, or email, so you cannot find a person by name or say who an ID is.

To look at one student, get their enrollment ID (`enrollment/<enrollment_id>`, whose `user_id` is in the `students` dataset) or attempt ID (`assessment_instance/<id>`) from the PrairieLearn page URL — either from the page context if your environment provides it, or by asking the instructor for the URL or ID from the course instance's Students or Assessment page.
