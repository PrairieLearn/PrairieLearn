---
name: copy-course-instance-to-new-term
description: Copy a PrairieLearn course instance to a new term, moving every assessment date onto the new term's academic calendar and clearing what belonged to the old term's students. Use when an instructor asks to set up a new term from a past one or to move deadlines to another term's calendar.
---

# Copy a course instance to a new term

Set up a new course instance that runs the new term the way the source one ran its term.

- Copy the source [course instance](https://docs.prairielearn.com/courseInstance/)'s directory under `courseInstances/`. Give the copy a new `uuid` and long name, and don't carry over `shareSourcePublicly` unless the instructor asks.
- Move every date to the same week of instruction, weekday, and time in the new term, using the university's academic calendar for both terms.
- Keep deadlines off holidays and breaks.
- In `infoCourseInstance.json`, replace `allowAccess` with [`publishing`](https://docs.prairielearn.com/courseInstance/#publishing-controls) dates for the new term, as copying in PrairieLearn does. A rule with `"institution": "Any"` becomes `"selfEnrollment": { "restrictToInstitution": false }`. Keep `allowAccess` only if a rule has `"institution": "LTI"`, which LTI 1.1 needs.
- Migrate every assessment that still uses legacy `allowAccess` to `accessControl`. Convert it with the `migrate_assessment_allow_access` tool rather than by hand: pass its `allowAccess` rules, without the old term's rules for individual students, and the copy's `publishing` start date as the fallback release date; replace `allowAccess` with the `accessControl` it returns, then move the dates in `accessControl`. If the tool can't convert the rules, use its errors and the [`accessControl` docs](https://docs.prairielearn.com/assessment/accessControl/) to write `accessControl` that gives students the same access, and in the proposal show the instructor the old and new behavior and ask about anything the new format can't express exactly. Keep `allowAccess` only if the instructor asks to. In the proposal, list the converter's notes for each assessment.
- Remove rules for individual students in the old term: legacy `allowAccess` rules with `uids`, and [`accessControl`](https://docs.prairielearn.com/assessment/accessControl/) entries after the first that have no `labels`. Don't show their UIDs or names.
- Before editing dates, send one proposal: both terms' dates, linking the calendars; a table of the assessments whose dates need a look, with old date, new date, and why; and the decisions that need the instructor.
- Apply their answer and submit the copy for review. A review can change at most 100 files; if the copy needs more, tell the instructor it comes in several reviews and isn't complete until the last one is approved.
- Don't edit the source course instance or any questions.
- Finish by listing what's still to set up in PrairieLearn outside the course files, such as PrairieTest exams, which the copied `examUuid`s still point to.
- Use the terms PrairieLearn shows instructors.
