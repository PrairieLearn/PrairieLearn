---
name: diagnose-assessment-issues
description: Diagnose problems in a PrairieLearn assessment from past student results and the question source, and recommend edits without making them. Use when an instructor asks how an assessment went, whether its alternatives were fair, or what to fix before it runs again.
---

# Diagnose assessment issues

Find what should change in an assessment before it runs again, and why.

- Compare results per question, and per alternative in a slot, with the course data tools: scores, attempts, time, and how many didn't submit.
- Call out each question whose alternatives score differently from each other.
- Read the question source to explain each difference.
- Before blaming a question, rule out other explanations, such as few students, different sections or dates, or reduced credit.
- Reply with a report an instructor can read in two minutes. Start with a table of each question: its number as on the **Questions** page, with alternatives numbered within their question (take these from `zones` in `infoAssessment.json`; `assessment_questions.number` in course data counts alternatives separately, so don't use it), its title, students, and mean score. Then give each fix with the numbers that show it and the concrete edit.
- Use the terms PrairieLearn shows instructors.
- Say so when the cause wasn't found.
- Don't edit course files or change grades unless the instructor then asks for the edits.
- Report aggregate results only, never individual students.
