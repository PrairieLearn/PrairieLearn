---
name: diagnose-assessment-issues
description: Diagnose problems in a PrairieLearn assessment from past student results and the question source, such as alternatives that aren't comparable, questions that take far longer than intended, and grading that distorts scores. Use for requests such as "How did Quiz 4 go?", "Were the variants fair?", or "What should we fix in Quiz 6 before next term?" Reports recommended edits without making them.
---

# Diagnose assessment issues

Find what should change in an assessment before it runs again, and why.

- Compare results per question, and per alternative in a slot, with the course data tools: scores, attempts, time, and how many didn't submit.
- Read the question source to explain each difference.
- Rule out other explanations first, such as small samples, alternatives given on different days, or scores staff changed.
- Reply with a report an instructor can read in two minutes, in the format below.
- Say so when the cause wasn't found.
- Don't edit course files or change grades.
- Report aggregate results only, never individual students.

## Report

```markdown
**<Assessment> · <course instance> · <number> students**

**<Number> fixes.** <Or "Nothing needs fixing.">

| Question                                              | Students |    Mean | Difference |
| ----------------------------------------------------- | -------: | ------: | ---------: |
| 1 · <what it asks> · 10 pts                           |      240 |     88% |            |
| 2 · <what they share> · 4 alternatives, 5 pts         |      240 |  90–96% | within ±4% |
| ⚠️ **3 · <what they share> · 2 alternatives, 15 pts** |  **238** | **72%** |            |
| ↳ ⚠️ **3.1 · <what it asks>**                         |  **119** | **62%** |   **−10%** |
| ↳ 3.2 · <what it asks>                                |      119 |     82% |       +10% |

**⚠️ 1. <The fix, as an instruction>**

<Which students lost how many points, the numbers that show it, and why, or "Cause not found".>

→ <The concrete edit, linking the file to change.>

**Worth a look**

- <A smaller or unexplained issue, in one line.>

_Data: <the offering, number of students, and any limits on the conclusions.>_
```

- Keep these four columns. List every question worth points, numbered as on the assessment's **Questions** page: each entry in a zone from 1, continuing across zones, with alternatives as 4.1 and 4.2. The `number` column in course data counts every alternative separately, so don't report it.
- Expand a question into one row per alternative only when it has a problem. **Difference** is the row's mean minus its question's mean.
- Mark with ⚠️ and bold only the rows the fixes are about. Give at most four fixes, ordered by effect on students.
