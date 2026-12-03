---
name: migrate-course-instance
description: Set up a PrairieLearn course instance for a new term from an existing one, moving every assessment date onto the new term's academic calendar and clearing what belonged to the old term's students. Use for requests such as "Set up Spring 2027 from Fall 2026" or "Shift our deadlines to next term's calendar".
---

# Migrate a course instance to a new term

Set up a new course instance that runs the new term the way the source one ran its term.

- Copy the source [course instance](https://docs.prairielearn.com/courseInstance/).
- Move every date to the same week of instruction, weekday, and time in the new term, using the university's academic calendar for both terms.
- Keep deadlines off holidays and breaks.
- Remove access rules and extensions given to individual students in the old term. Don't show their UIDs or names.
- Before editing dates, send one proposal in the format below, then ask one question with your plan as the recommended answer.
- Apply their answer and submit the copy for review.
- Don't edit the source course instance or any questions.

## Proposal

- Both terms' instruction dates, breaks, and finals, a line each, linking the calendars.
- Each assessment set's pattern, a line each, such as "Homework: opens Tuesday 08:00, due the next Tuesday 23:59".
- A table of the assessments that need a look, in date order:

  | Assessment | Was               | Now               | Note                       |
  | ---------- | ----------------- | ----------------- | -------------------------- |
  | HW 12      | Tue, Nov 24 23:59 | Tue, Apr 27 23:59 | Fall date was during break |

  Then say how many other assessments moved by their set's pattern.

- The decisions, each with your default, such as removing five per-student overrides.

## Handoff

- **Result:** the new course instance and how many dates moved.
- **Decisions:** each one applied.
- **Still to do in PrairieLearn:** what lives outside the course files, such as PrairieTest exams by assessment name, staff, and files too large for review.
