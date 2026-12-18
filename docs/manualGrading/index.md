# Manual grading

Use the **Manual Grading** tab on an assessment to grade all submissions for one question at a time. You can enter a score, use a rubric, leave written feedback, and [annotate submitted work](annotations.md).

- **Setting up an assessment?** [Assign manual points](#configuring-a-question-for-manual-grading) to all or part of a question.
- **Grading offline?** [Download answers and upload scores](#manual-grading-using-file-uploads) in a CSV file.
- **Looking for your own feedback?** See the [student guide to reviewing feedback](../student-guide/feedback.md).

## Grade a submission { #manual-grading-using-the-web-user-interface }

1. Open the assessment and select **Manual Grading**. Each question shows how many submissions still need grading.
2. Select **Grade next submission** to start, or select a question title to [find a specific submission](#find-and-assign-submissions).
3. Review the student's latest answer. If **Submitted files** appears in the question card, select **Review** for code or **Annotate** for a written answer, document, or image.
4. In the grading panel, enter **Points** or a **Percentage**, or [select the rubric items that apply](#grading-a-submission-using-a-rubric). For questions with automatic grading, you can also adjust the automatic score. Use **Feedback** for comments about the answer as a whole. You can format this feedback with Markdown.
5. Finish any open comment and select **Grade**. This records the score, overall feedback, and saved annotations for this submission, then moves you to the next submission for the same question. Students can [review their feedback](../student-guide/feedback.md) when the assessment allows it.

Select **Next** to move on without submitting a grade. If you need a second opinion, open the arrow next to **Next** to assign the submission to another grader.

- **Skip graded submissions** takes you to work that still requires grading.
- **Skip submissions not assigned to me** prioritizes your assignments, then unassigned work. It skips submissions assigned to other graders.

If the page warns that the assessment is still open, the student may submit another answer. Check any credit warning before grading. A manual grade overrides credit limits for that assessment attempt.

!!! tip "Grading with keyboard shortcuts"

    Turn on **Enable single-key shortcuts** in **User settings**. Use **F** to focus the feedback box, **A** to open the adjustment field, **G** to grade, and **N** to move to the next submission. When an annotation editor is open, move focus to the grading panel first. Shortcuts are inactive while you're typing in a field.

### Saving drafts and submitting grades

When your course uses grading drafts, check the status below **Grade** and **Next** to see whether your changes have been submitted. Course staff share one draft per submission, including points, rubric selections, adjustments, written feedback, and annotations. **Only staff can see a draft.** A saved draft doesn't change the student's score or feedback.

![Pending changes below Grade and Next. Draft saved confirms that staff can return to the edits while the student still sees the previous grade.](draft.png)

| Status in the grading panel | What to do                                                                                                                                                                     |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Ungraded**                | Select **Grade** to record the first grade, even if the starting score is already correct.                                                                                     |
| **Pending changes**         | Wait for **Draft saved** before closing the tab, or select **Next** to save the draft and move on. Select **Grade** when the edits are ready for the student.                  |
| **Graded**                  | The grade has been submitted. **Grade** becomes available again when you edit the score, feedback, or annotations. The student sees the previous result until you grade again. |

!!! warning "Discarding a shared draft"

    **Discard changes** removes **all** pending edits to this submission, including other graders' work. It restores the last submitted grade, feedback, and annotations. If there was no previous grade, the submission returns to **Ungraded**.

If you don't see the draft status, submit your score and written feedback with **Grade** before leaving the page. Where annotations are available, completed marks save automatically and stay private to staff until you grade the submission.

### Find and assign submissions

Select a question title on **Manual Grading** to see its submission list. Filter **Grading status** to find work to finish. The same labels appear in the downloaded list.

| Grading status              | What it means                                                              |
| --------------------------- | -------------------------------------------------------------------------- |
| **Requires grading**        | The submission needs grading and has no pending edits.                     |
| **Grading in progress**     | The submission needs grading and a staff member has saved a draft.         |
| **Graded**                  | The submission is marked as graded and has no pending edits.               |
| **Graded, changes pending** | The submission is marked as graded and staff have saved changes to review. |

To divide work, select submissions and choose **Tag for grading**, then choose a grader. Only staff with [Student Data Editor access](../course/index.md#student-data-access-roles) can be assigned submissions. To revisit a set of answers, choose **Tag as required grading**. Changing a tag changes the work list and leaves the student's score and feedback in place.

!!! info "Order of student submissions"

    Each question lists submissions in a different order. Reloading the list keeps that order. Your grading filters determine which submission opens next. This helps reduce the effect of grading order on any one student or group.

    For more on grading order and bias, see the following studies.

    - Wang, Zhihan (Helen) and Pei, Jiaxin and Li, Jun, [*30 Million Canvas Grading Records Reveal Widespread Sequential Bias and System-Induced Surname Initial Disparity*](https://ssrn.com/abstract=4603146) (2023).
    - Goldbach, C., Sickmann, J., & Pitz, T. [*Sequential decision bias – evidence from grading exams*](https://doi.org/10.1080/00036846.2021.1976390). Applied Economics (2021), 54(32), 3727–3739.

### Returning annotations on submitted files

If your course supports annotation, use **Submitted files** in the question card to work on the latest submission. You can move between files while keeping the grading panel open. Each file keeps its own marks. The student's originals stay unchanged.

- [Review code and comment on written answers](annotations.md#code-and-written-answers).
- [Mark up PDFs, Word documents, and images](annotations.md#documents-and-images).
- [Link feedback to a rubric item](annotations.md#link-annotations-to-a-rubric).

Select **Grade** for the individual submission to include all its marked files. If you're grading a group of similar submissions, choose **This instance question** under **Grade options**. Grading the whole submission group, [AI grading](../aiGrading/index.md), and uploading scores by CSV leave file feedback unchanged.

### Reviewing previous grades

When your course uses grading history, you can check what you returned to a student without opening a new draft.

1. Find the **Submitted answer** for the attempt you want.
2. Expand **Grading annotations**. This section appears only if the attempt has files with marks. The number in parentheses counts those files. For more than 10 files, expand the remaining files below the list.
3. Select **View annotations** beside a file to open a read-only copy in a new tab. Documents and images open as marked-up PDFs. Written answers and code open with comments and highlights in PrairieLearn.

![Grading annotations expanded for five files. Each has a View annotations button, with a View grading history link below the list.](grading-annotations.png)

To compare grades, select **Grading history** in the grading panel. If **View grading history** appears under a submitted answer, it takes you directly to that attempt.

History lists the newest submission and grade first. Each grade shows the grader's name, date, score, written feedback, rubric items, and annotated files. You can also download the original files for each submission. Older grades may have only some of these details.

For example, **Grade 2** under **Submission 1** is a revision of the first attempt. A new attempt appears as **Submission 2** and starts with unmarked files, even if the student reused the filenames. Students see only the latest feedback for each attempt.

### Resolve a grading conflict

If PrairieLearn asks you to review changes, check what changed before trying to grade again.

| What you see                         | How to continue                                                                                                                                                                       |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A draft couldn't be saved            | Keep the page open. Select **Retry** in the grading panel or **Retry autosave** in the editor. Wait for confirmation before leaving.                                                  |
| Another grader saved a newer draft   | Copy any text you haven't saved, then reload the page to see the latest draft. Check with your co-grader before reapplying your changes.                                              |
| **The grade or rubric changed**      | Compare the current score, rubric selections, and feedback with your draft. Choose **Keep reviewed draft** to continue editing it, or **Discard changes** to keep the current result. |
| **Grading conflict identified**      | Compare the two scores and feedback. Choose **Accept existing score** to keep the grade already recorded or review the conflicting grade and select **Grade** to use it.              |
| **Review changed annotations**       | Open each listed file in a new tab. Return to the grading page, check **I have reviewed these file changes**, and select **Grade** again.                                             |
| The student submitted another answer | Reopen the question and grade the latest submission. Check that you're commenting on the right files.                                                                                 |

## Configuring a question for manual grading

Set `manualPoints` in the [assessment configuration](../assessment/configuration.md#question-specification). In this example, staff assign all 2 points for the first question. The second combines 2 automatic points with 6 manual points.

```json title="infoAssessment.json"
{
  "questions": [
    { "id": "manualGradingOnly", "manualPoints": 2 },
    { "id": "combinedManualAndAutoGrading", "autoPoints": 2, "manualPoints": 6 }
  ]
}
```

For a fully manually graded question, students use **Save**. Each save records a submission. By default, graders see the last submission of the last variant. To keep students on one variant even on homework, set `singleVariant` in the [question's metadata](../question/overview.md#metadata-infojson).

```json title="info.json"
{
  "uuid": "cbf5cbf2-6458-4f13-a418-aa4d2b1093ff",
  "singleVariant": true
}
```

You can manually grade answers from any [question element](../elements/index.md). To give feedback directly on a student's work, choose a [supported format](annotations.md#choose-a-file). Use a [rich-text editor](../elements/pl-rich-text-editor.md) for essays, a [file editor](../elements/pl-file-editor.md) for source code, or a [file upload](../elements/pl-file-upload.md) for documents and images. Give each submitted file a distinct name.

To simplify the grader's view, wrap long instructions in [`pl-hide-in-manual-grading`](../elements/pl-hide-in-manual-grading.md). Put staff-only solutions or scoring guidance in [`pl-manual-grading-only`](../elements/pl-manual-grading-only.md).

## Rubrics

A rubric gives graders a common set of criteria, point values, and feedback. You can also use a rubric for [AI grading](../aiGrading/index.md).

### Creating a rubric for manual grading

1. Open the question's submission list or an individual submission and expand **Rubric settings**. If the question already has a rubric, you can also select **Edit rubric** in the grading panel.
2. For a question with automatic points, decide whether to apply the rubric to **manual points** or **total points**. Manual points add to the automatic score. Total points replace it.
3. Choose **Positive grading** to start at zero and award points, or **Negative grading** to start at the maximum and deduct penalties. You can mix positive and negative items in either mode. Use a zero-point item to give feedback without changing the score.
4. Select **Add item** for each criterion. Enter **Points** and a **Description**. Use **Detailed explanation** for additional feedback to the student and **Grader note** for staff-only guidance.
5. Under **Show to students**, choose **Always** to show the criterion on every graded submission or **If selected** to show it only when applied. Select **Save**.

By default, the rubric score stays between zero and the maximum points. Use **Minimum rubric score** to allow negative scores or **Maximum extra credit** to allow additional points. Use **Grader guidelines** for instructions that apply to the entire rubric.

![A six-point rubric with one zero-point feedback item, a column for grader notes, and options for showing criteria to students.](rubric_settings.png)

You can reuse a rubric across questions with **Export rubric** and **Import rubric**. Check the point totals and wording before saving.

### Personalize rubric feedback

Use the entries listed below the rubric items to include values from the student's particular question, correct answer, or submitted answer. Select an entry to copy it into a description, explanation, grader note, or guideline. For example, `{{params.starting_index}}` shows the starting index for that student's problem.

![Rubric items using the starting index for the student's variant](rubric_items_setting.png)

![Student feedback with the starting index filled in](student_feedback_with_rubrics.png)

### Grading a submission using a rubric

Select the criteria that apply to the answer. With single-key shortcuts enabled, press **1** through **9**, then **0** for the tenth item, to toggle a selection. You can also [link an item to specific work](annotations.md#link-annotations-to-a-rubric) so the student can see why it applies.

For a one-off exception, select **Apply adjustment** and enter a positive or negative value. If several answers need the same adjustment, consider adding a rubric item. Review the total, then select **Grade**.

### Updating the rubric

Saving changes in **Rubric settings** can affect previously graded submissions, even while you're working on a draft for one student.

- Adding an item leaves existing scores unchanged.
- Changing an item's points recalculates scores where that item was applied. Deleting the item recalculates those scores without it.
- Editing a description or explanation updates rubric feedback without changing scores. Earlier annotated files retain the wording returned with them.
- Changing the minimum score or maximum extra credit recalculates all scores for that rubric.

To review prior work after a substantial change, check **Require all graded submissions to be manually graded/reviewed** before saving.

## Manual grading using file uploads

Use a CSV file to grade offline or update many scores at once. To return marks on individual files, [grade each submission in PrairieLearn](annotations.md#return-feedback).

### Downloading the students' submitted answers

On the assessment's **Downloads** tab, choose `<assessment>_submissions_for_manual_grading.csv`. Each row corresponds to a submitted answer.

```csv
uid,uin,qid,old_score_perc,old_feedback,old_auto_points,old_manual_points,submission_id,params,true_answer,submitted_answer,old_partial_scores,partial_scores,score_perc,feedback
student1@example.com,1,explainMax,0,,0,0,42983,{},{},{"ans": "returns the maximum value in the array"},,,,
student2@example.com,2,explainMax,0,,0,0,42984,{},{},{"ans": "gives the set of largest values in the object"},,,,
student2@example.com,2,describeFibonacci,100,,10,0,42987,{},{},{"ans": "calculates the n-th Fibonacci number"},,,,
```

- Keep `submission_id` to identify the exact attempt. Keep `uid` and `qid` so PrairieLearn can check the student and question. For group assessments, `group_name` and `uid_list` replace `uid` and identify the group and its members.
- Review the question data in `params` and `true_answer`, and the student's response in `submitted_answer`. The columns beginning with `old_` show the current scores and any previous feedback.
- Fill in the blank columns for the score, written feedback, and any partial scores.

For file submissions, also download `<assessment>_files_for_manual_grading.zip`. Enter your scores and feedback in the CSV. For workspace questions, specify which files to include in the ZIP using `gradedFiles` in the [question's `info.json`](../workspaces/index.md#infojson).

```json title="info.json"
{
  "workspaceOptions": {
    "gradedFiles": ["starter_code.h", "starter_code.c"]
  }
}
```

### Uploading the scores and feedback

1. Choose the columns to update. Leave `score_perc` or `feedback` blank to keep that value unchanged.
2. On the assessment's **Students** tab, open **Upload** and select **Upload question scores**.
3. Upload the edited CSV and review the results for errors. PrairieLearn recalculates the assessment total using 100% credit for the uploaded scores.

| To update                             | Use these columns                                                                                                                                              |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The entire question score             | Enter a percentage from 0 to 100 in `score_perc`, or rename that column to `points` and enter points.                                                          |
| Manual or automatic points separately | Replace `score_perc` with the relevant columns. Use `manual_points` and `auto_points` for points or `manual_score_perc` and `auto_score_perc` for percentages. |
| Written feedback                      | Enter plain text or Markdown in `feedback`. Students see it above the submitted answer when feedback is available.                                             |

![Written feedback above a student's submitted answer](manualGradingFeedback.png)

PrairieLearn matches each row by `submission_id` and reports an error if a supplied `uid`, `group_name`, or `qid` disagrees. If you omit `submission_id` or leave it blank, you must include `instance`, `qid`, and either `uid` or `group_name`. You can leave the answer, question data, and previous scores in the file. Uploading those columns doesn't change them.

### Assigning partial scores

To grade parts of an answer separately, enter a JSON object in `partial_scores`. Use a key for each part, typically the element's `answers-name`. Give each part a `score` between 0 and 1 and an optional `weight` (default 1). You can include feedback for each part.

```json
{
  "answer1": { "score": 0.7, "weight": 2, "feedback": "Almost there!" },
  "answer2": { "score": 1, "weight": 1, "feedback": "Great job!" }
}
```

If you supply partial scores and leave `auto_score_perc` and `auto_points` empty, PrairieLearn uses the weighted average for the automatic score. In this example, 70% counts twice and 100% counts once, for a result of 80%.

!!! warning "Check the existing partial scores"

    Some elements, including drawings and matrices, need additional information to display the answer correctly. Follow the structure in `old_partial_scores` when editing their partial scores.
