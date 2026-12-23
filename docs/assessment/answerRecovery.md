# Recovering unsaved answers

PrairieLearn periodically saves drafts as students work on an assessment. Students can use these drafts to recover their work if they lose their internet connection or accidentally close their browser. You can also review a student's draft and submit it on their behalf, even after an exam closes.

Encourage students to save their answers before leaving a question. A draft may be missing their most recent changes, and **PrairieLearn does not grade drafts when an exam closes**.

## How students restore a draft

To restore a draft, a student must still be able to edit their answer. When they return to the same version of the question, the **You have unsaved work** message shows when the draft was last saved.

- **Restore answers** saves the draft as the student's latest answer without grading it. This replaces any changes the student has made since reopening the question.
- **Discard draft** deletes the draft and leaves the student's current answers unchanged.

If the student makes changes and leaves them unsaved for two minutes, PrairieLearn may replace the draft with those changes.

For group assessments, each student can restore only their own draft. Restoring a draft saves the answer for the entire group and may cancel grading of the group's previous answer.

## Recover a draft for a student

1. Open the assessment in **Staff view** and select the **Students** tab.
2. In the **Instance** column, select the student or group.
3. In the **Questions** table, click **View** under **Unsaved work** for the question you want to review.
4. Check the answer and the time it was last saved. If several group members have drafts, use **Draft author** to switch between them.
5. Click **Save and grade** to submit the answer on the student's behalf. This option requires permission to edit student data.

If [real-time grading is disabled](configuration.md#disabling-real-time-grading) for a question, you can review the draft while the exam is open. Wait until the student's exam closes to use **Save and grade**.

You can review a draft but cannot submit it if the question was reset, the student has no attempts left on an exam question, or that version of a homework question is closed. To adjust the score manually, click the pencil icon in the **Awarded points** column.

## Grading and credit

For auto-graded questions, the [available credit](accessControl.md#credit) depends on who recovers the answer.

- If a student selects **Restore answers**, PrairieLearn uses the credit available at that time.
- If you select **Save and grade**, PrairieLearn uses the credit available when it last saved the draft.

Credit applies to the overall assessment score. For example, suppose a student earns 9 out of 10 points, but a late penalty caps their score at 80%. If you submit a draft that PrairieLearn saved before the deadline, the student's score can increase to 90% even if the recovered answer earns no points.

If the question requires [manual grading](../manualGrading/index.md#manual-grading-using-the-web-user-interface), grade the recovered answer as you would any other submission.

## Limitations

- Drafts expire 90 days after their last update. PrairieLearn may discard a draft sooner if the student chooses to leave the page after their browser warns them about unsaved changes.
- Drafts include the student's last saved [sketch](../elements/pl-sketch.md). To include later changes to the sketch, the student must save it again.
- Editing workspace files alone does not create a draft. When you recover a draft, PrairieLearn uses the current workspace files, which may have changed since the deadline. If there is no draft, you can still [submit workspace files on the student's behalf](../faq.md#how-do-i-submit-an-answer-on-behalf-of-a-student).
