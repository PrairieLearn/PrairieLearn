# Shared spreadsheet datasets

This demo uses assessment-instance shared state from PrairieLearn PR #15497 to
split two BADM 210 spreadsheet assignments into 36 independently graded questions.
The assessment starts with one acknowledgment question that initializes a shared
dataset seed. Its `advanceScorePerc: 100` gate unlocks both dataset zones only
after successful initialization:

- Orchard Sales: 13 questions using `analytics_exam.xlsx`.
- Retail Sales: 23 questions using `badm210_mp02.xlsx`.

In Example Course, Spring 2015 (SectionA), open **Exam 6: Demo: Shared spreadsheet
datasets**. Submit the start question, then open any question in either zone.
Download its workbook once and answer that zone's questions in any order. The
dataset key shown in each question matches the key in the workbook's **Unique
Student Info** sheet. There is no file upload.

To demonstrate assessment scoping, start a second assessment instance as another
student. It gets an independent key and different workbook data. Returning to
the first instance, revisiting questions, or downloading a workbook again keeps
the original data. Regrading the start question never overwrites an initialized
key. Only the start question writes shared state; consumers treat the seed as
read-only. This is an authoring convention, not a read-only API permission.

Standalone question previews use the shared object's default seed of zero until
the start question is graded. This gives individual previews and the example
course lifecycle tests a valid dataset without depending on question order.
After initializing preview state, request a new variant to replace an earlier
preview generated with the default seed. Real assessment instances use the gate
to initialize the student-specific key before any spreadsheet question opens.

The questions bind `assessmentSpreadsheet` from `exampleCourse/infoCourse.json`
to the local name `workbook`. The helper in
`exampleCourse/serverFilesCourse/shared_spreadsheet.py` accepts and returns plain
values: `generate_dataset(dataset, seed)` returns the spreadsheet, prompts, and
answers, while `build_workbook(spreadsheet, dataset_key)` returns XLSX bytes.
Question hooks use `pl.QuestionData` and handle all shared-state access and
`params`/`correct_answers` updates.

Each dataset uses a separate deterministic random stream derived from the shared
key. Each question saves the spreadsheet and key in its variant's `params` so
that its file callback needs no live shared state. The helper uses PrairieLearn's
existing `openpyxl` dependency; no course-vendored library or tooling is needed.
Only the seed is cached because the PR caps each shared object at 4096 bytes.

This content was ported from `PrairieLearn/pl-badm210` commit
`60834009b744f92cefa9a220c8aefde504566b6e`, preserving the full dataset sizes,
question parts, tolerances, and typed helper APIs. The original source questions
are `EX01_3DS_Excel` and `MP02_StatMeasures`. Keep the generator algorithm fixed
while students have active attempts: a changed generator could disagree with
previously frozen variants that share the same seed.
