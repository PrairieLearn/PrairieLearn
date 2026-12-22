# Manual grading

Use the **Manual Grading** tab on an assessment to grade all submissions for one question at a time. You can enter a score, use a rubric, leave written feedback, and [annotate submitted work](annotations.md).

- **Setting up an assessment?** [Assign manual points](#configuring-a-question-for-manual-grading) to all or part of a question.
- **Grading offline?** [Download answers and upload scores](#manual-grading-using-file-uploads) in a CSV file.
- **Looking for your own feedback?** See the [student guide to reviewing feedback](../student-guide/feedback.md).

## Grade a submission { #manual-grading-using-the-web-user-interface }

1. Open the assessment and select **Manual Grading**. Each question shows how many submissions still need grading.
2. Select **Grade next submission** to start, or select a question title to [find a specific submission](#find-and-assign-submissions).
3. Review the student's latest answer. If **Submitted files** appears in the question card, select **Annotate** next to the file you want to mark up.
4. In the grading panel, enter **Points** or a **Percentage**, or [select the rubric items that apply](#grading-a-submission-using-a-rubric). For questions with automatic grading, you can also adjust the automatic score. Use **Feedback** for comments about the answer as a whole. You can format this feedback with Markdown.
5. Finish or cancel any open comment and select **Grade**. This submits the score, overall feedback, and saved marks on all files in this submission. You'll move to the next submission for the same question. Students can [review their feedback](../student-guide/feedback.md) when the assessment allows it.

Select **Next** to move on without submitting a grade. If your course uses [grading drafts](#saving-drafts-and-submitting-grades), **Next** saves your edits. To ask another grader for a second opinion, select the arrow beside **Next** and assign the submission to them.

- **Skip graded submissions** takes you to work that still requires grading.
- **Skip submissions not assigned to me** prioritizes your assignments, then unassigned work. It skips submissions assigned to other graders.

If the page warns that the assessment is still open, the student may submit another answer. Check any credit warning before grading. A manual grade overrides credit limits for that assessment attempt.

!!! tip "Grading with keyboard shortcuts"

    Turn on **Enable single-key shortcuts** in **User settings**. Press **F** to focus the feedback box, **G** to grade, or **N** to move to the next submission. With a rubric, **A** opens the adjustment field. When annotating, move focus to the grading panel first. Shortcuts are inactive while you're typing in a field.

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

If you don't see the draft status, submit your score and written feedback with **Grade** before leaving the page. Completed annotations save automatically. Other graders can see them before you submit the grade.

### Find and assign submissions

Select a question title on **Manual Grading** to see its submission list. The **Grading status** filter and the downloaded list use two statuses. **Requires grading** includes new work and answers tagged for review. **Graded** means no further review is requested.

A **Pending changes** badge beside either status means a grader has saved a draft. The student continues to see the last submitted grade and feedback.

To divide work, select submissions and choose **Tag for grading**, then choose a grader. Only staff with [Student Data Editor access](../course/index.md#student-data-access-roles) can be assigned submissions.

To review answers again, choose **Tag for grading** → **Tag as required grading**. This leaves the existing grade and feedback in place. If the grade is correct, open the arrow beside **Next** on the grading page and choose **Tag as graded (keep current grade)**. To submit edits, choose **Grade**.

!!! info "Order of student submissions"

    Each question lists submissions in a different order. Reloading the list keeps that order. Your grading filters determine which submission opens next. This helps reduce the effect of grading order on any one student or group.

    For more on grading order and bias, see the following studies.

    - Wang, Zhihan (Helen) and Pei, Jiaxin and Li, Jun, [*30 Million Canvas Grading Records Reveal Widespread Sequential Bias and System-Induced Surname Initial Disparity*](https://ssrn.com/abstract=4603146) (2023).
    - Goldbach, C., Sickmann, J., & Pitz, T. [*Sequential decision bias – evidence from grading exams*](https://doi.org/10.1080/00036846.2021.1976390). Applied Economics (2021), 54(32), 3727–3739.

### Returning annotations on submitted files

If your course supports annotation, use **Submitted files** in the question card to work on the latest submission. You can move between files while keeping the grading panel open. Each file keeps its own marks. The student's originals stay unchanged.

- [Review code and comment on written answers](annotations.md#code-and-written-answers).
- [Mark up PDFs, Word documents, Jupyter notebooks, and images](annotations.md#documents-and-images).
- [Link feedback to a rubric item](annotations.md#link-annotations-to-a-rubric).

Select **Grade** for the individual submission to include all its marked files. If you're grading a group of similar submissions, choose **This instance question** under **Grade options**. Grading the whole submission group, [AI grading](../aiGrading/index.md), and uploading scores by CSV leave file feedback unchanged.

### Reviewing previous grades

If your course uses grading history, you can review earlier feedback without editing the grade. To see the most recent marks on an answer, scroll to its **Submitted answer** panel.

1. Expand **Grading annotations**. The number in parentheses counts files with marks. If there are more than 10, expand the remaining files below the list.
2. Select **View annotations** beside a file to open it in a new tab. Documents and images open as marked-up PDFs. Code and written answers open in a read-only view in PrairieLearn.

To compare the marks with the original, look for **Files** in the same panel. If the question includes previews, select **Show preview** beside a file. For long lists, use **Search files** or **Show all**.

![Grading annotations expanded for five files. Each has a View annotations button, with a View grading history link below the list.](grading-annotations.png)

**Grading annotations** is hidden if the latest feedback for that answer has no marks. To see earlier marks, open **Grading history** in the grading panel. The **View grading history** link under an answer takes you directly to that submission.

The history lists manual grades newest first. Compare scores, graders, dates, feedback, rubric items, and marked files. Under **Original files**, you can download the submitted work or preview a Jupyter notebook. Older grades may have fewer details.

For example, **Grade 2** under **Submission 1** is a revision of the first grade. **Submission 2** is a new answer and starts with unmarked files, even if the student submitted the same files again. Students see only the latest returned feedback for each answer.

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

Set `manualPoints` in the [assessment configuration](../assessment/configuration.md#question-specification). This excerpt shows the `questions` list in one assessment zone. Staff award both points for the first question. The second combines 2 automatic points with 6 manual points.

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

To reuse a rubric, choose **Export rubric** on the original question and **Import rubric** on the new one. PrairieLearn scales the imported point values to match the new question's maximum. Check the points and any numbers in the descriptions before saving.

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

On the assessment's **Downloads** tab, choose `<assessment>_submissions_for_manual_grading.csv`. The CSV includes the latest answer to each question on each student's or group's most recent assessment attempt. Download submitted files separately.

- Keep `submission_id` to identify the exact answer. Keep `qid` and `uid` (or `group_name` for a group) so PrairieLearn can check the question and student or group.
- Review `params` and `true_answer` for the question details and `submitted_answer` for the student's response. Columns starting with `old_` show existing scores and feedback.
- Enter your changes in the blank `score_perc`, `feedback`, and `partial_scores` columns as needed.

To review submitted files, download `<assessment>_files_for_manual_grading.zip`. For workspace questions, specify which files to include in the ZIP using `gradedFiles` in the [question's `info.json`](../workspaces/index.md#infojson).

```json title="info.json"
{
  "workspaceOptions": {
    "gradedFiles": ["starter_code.h", "starter_code.c"]
  }
}
```

### Uploading the scores and feedback

!!! warning "Uploading scores for a question with a rubric"

    Uploading a total score or a manual score clears the rubric selections for that answer. Uploading only written feedback or automatic scores preserves the selections. Previously returned file annotations stay in place in either case.

1. Choose the columns to update. Leave `score_perc` or `feedback` blank to keep that value unchanged.
2. On the assessment's **Students** tab, open **Upload** and select **Upload question scores**.
3. Upload the edited CSV and review the results for errors. PrairieLearn recalculates the assessment total using 100% credit for the uploaded scores.

| To update                             | Use these columns                                                                                                                                              |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The entire question score             | Enter a percentage from 0 to 100 in `score_perc`, or rename that column to `points` and enter points.                                                          |
| Manual or automatic points separately | Replace `score_perc` with the relevant columns. Use `manual_points` and `auto_points` for points or `manual_score_perc` and `auto_score_perc` for percentages. |
| Written feedback                      | Enter plain text or Markdown in `feedback`. Students see it above the submitted answer when feedback is available.                                             |

![Written feedback above a student's submitted answer](manualGradingFeedback.png)

If you're editing the downloaded CSV, keep `submission_id`. PrairieLearn reports an error if the supplied `uid`, `group_name`, or `qid` doesn't match that submission. You can leave the question data, answer, and previous scores in the file.

If you create your own CSV without `submission_id`, include `uid` (or `group_name`), `instance`, and `qid`. Use the assessment attempt number for `instance`. For example, this row gives 80% and written feedback for one question on a student's first attempt.

```csv
uid,instance,qid,score_perc,feedback
student1@example.com,1,explainMax,80,"Correct result, but explain why it works."
```

### Assigning partial scores

To grade parts of an answer separately, enter a JSON object in `partial_scores`. Use a key for each part, typically the element's `answers-name`. Give each part a `score` between 0 and 1 and an optional `weight` (default 1). You can include feedback for each part.

```json
{
  "answer1": { "score": 0.7, "weight": 2, "feedback": "Almost there!" },
  "answer2": { "score": 1, "weight": 1, "feedback": "Great job!" }
}
```

Uploading a part replaces its previous entry. Parts you omit keep their existing scores. If you leave `auto_score_perc` and `auto_points` empty, PrairieLearn uses the weighted average of all parts for the automatic score. With just the two parts above, 70% counts twice and 100% counts once, for a result of 80%.

!!! warning "Check the existing partial scores"

    Some elements, including drawings and matrices, need additional information to display the answer correctly. Follow the structure in `old_partial_scores` when editing their partial scores.
