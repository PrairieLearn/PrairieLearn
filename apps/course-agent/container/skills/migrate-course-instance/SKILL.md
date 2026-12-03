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
- Before editing dates, send one proposal: both terms' dates, linking the calendars; a table of the assessments whose dates need a look, with old date, new date, and why; and the decisions that need the instructor.
- Show dates as PrairieLearn does, in the course instance's timezone with 12-hour times, such as "Tue, Sep 1, 11:59pm (CDT)". A time of 11:59:59pm is "end of day".
- Apply their answer and submit the copy for review.
- Don't edit the source course instance or any questions.
- Finish by listing what's still to set up in PrairieLearn, such as PrairieTest exams and staff.
- Use the terms PrairieLearn shows instructors, such as course instance, assessment set, and access rule.
