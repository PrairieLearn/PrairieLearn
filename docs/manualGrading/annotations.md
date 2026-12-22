# Annotating submissions

Leave a comment on a line of code, highlight a passage in an essay, or draw on a student's work. All your marks stay with the individual submission. Select **Grade** to return all your marks together. The assessment's feedback settings determine when students can see them.

## Choose a file

1. From **Manual Grading**, open a student submission. Find **Submitted files** at the bottom of the question card.
2. Select a filename or **Annotate**. The editor opens at that file, with the grading panel still available.
3. [Comment on code or writing](#code-and-written-answers), [mark up a page](#documents-and-images), or [connect a comment to the rubric](#link-annotations-to-a-rubric).
4. Finish your last comment. Select **Back** to return to the question, or [submit the grade](#return-feedback) directly from the editor.

| List          | What you can open                                                                                | Action                      |
| ------------- | ------------------------------------------------------------------------------------------------ | --------------------------- |
| **Text**      | Python (`.py`) and HTML (`.htm`, `.html`) source files and answers written in a rich-text editor | **Annotate**                |
| **Documents** | PDFs, Word documents (`.docx`), and JPEG, PNG, GIF, or WebP images                               | **Annotate**                |
| **Documents** | Jupyter notebooks (`.ipynb`), including saved outputs                                            | **Annotate** or **Preview** |

The **Text** and **Documents** headings appear only when both lists have files. Use **Download** to get an original file, including formats you can't annotate. You can give overall feedback on any file in the grading panel.

You can annotate only the latest submission. For earlier work, [review the feedback returned on that attempt](index.md#reviewing-previous-grades).

### Move between files

Each list in **Submitted files** is sorted alphabetically. The **Text** and **Documents** sidebars follow the same order. When there are multiple files, scroll through them or select a name or thumbnail in the sidebar to jump to that file. Use the sidebar button in the toolbar to hide or show the list.

If the submission also includes documents or images you can annotate, use **Text** and **Documents** at the top to switch views. The counts include only files you can annotate. For example, three code files and four written answers appear together as **Text (7)**. Finish or cancel any open comment before switching. Refreshing the page reopens the selected file.

For submissions with more than 10 files, **Search submitted files** searches all lists by filename. Each list initially shows up to 10 matches. Choose **Show all** or **Show fewer files** to expand or collapse just that list.

The **Submitted answer** for an attempt may also include a **Files** list with previews. That list shows the first 10 files alphabetically. Use **Search files** or **Show all** to find another preview for that attempt.

## Code and written answers

**Comment** is selected when you start. Select the words or code you want to discuss, type your feedback, and choose **Add comment**. You can also [reference a rubric item](#link-annotations-to-a-rubric) with or without a written comment.

![A grader comments on “3 and 5” in a written answer. The selected text appears above the comment field, with a Reference rubric item button below it.](annotating-text.png)

- **Code.** Click a line number to select a whole line, or drag across line numbers to select a range. A comment on lines 2–4 appears directly below line 4 for you and the student. Scroll horizontally to read long lines. HTML appears as source code.
- **Written answers.** The comment box quotes your selection. To reopen a comment, select its marked passage, or move to the passage with **Tab** and press **Enter**.

### Highlight, edit, or remove a mark

Choose **Highlight** and drag across text, code, or line numbers. The highlight saves immediately. Use the color circle beside **Highlight** to choose a color for subsequent marks. Switch back to **Comment** to write comments on new selections.

Select a highlight to add a comment. To revise a comment, open its marked passage or choose **Edit** below the code. If marks overlap, use **Overlapping annotations** to choose one. Select **Save changes** or **Remove annotation**.

## Documents and images

The editor opens PDFs, Word documents, Jupyter notebooks, and images in a continuous list. A divider shows where the next file starts. When there are multiple files or pages, select a sidebar thumbnail to jump to a page, or use **Previous page** and **Next page**. Use **Zoom in**, **Zoom out**, or **Fit** below the pages to adjust the view. Each file has its own page numbers and undo history. A mark stays on the page where you started it.

For a Jupyter notebook, choose **Annotate** to mark up a PDF of the submitted code, Markdown, and saved outputs, including PNG and JPEG plots. Choose **Preview** for a quick read-only view of the notebook. Neither option runs the code. Interactive outputs may appear as text or a placeholder in the PDF.

### Add a note

Choose **Text** and decide what the note should point to.

- **A location on the page.** Click where the note should appear.
- **A passage.** Drag across selectable text to attach a comment to those words.
- **A detail in a diagram or scan.** Drag from the detail to an empty space and release. An arrow points back to the starting spot. You can place the note in either side margin to keep the work readable. Choose **Fit** to see the full page and margins.

Enter your feedback and choose **Add comment**. You can also press **Ctrl+Enter** (**Command+Enter** on Mac) to save or **Escape** to cancel. If you scroll away, the unfinished note stays on its original page. Finish or cancel it before editing another file.

To edit a note, choose **Select**, double-click the note, make your changes, and select **Save note**. Click once to **Add arrow** or **Remove arrow**. Drag the note to move it without moving the tip, or drag the blue handle to point the arrow elsewhere.

!!! tip "Make visual feedback accessible"

    Pair important drawings, handwritten marks, and color highlights with a typed note explaining what to change. Students can [read typed comments with a screen reader](../student-guide/accessibility.md#reading-feedback-with-a-keyboard-or-screen-reader).

### Draw and highlight

Choose a tool, then adjust **Ink color**, **Stroke width**, or **Text size**. To set a precise text size, enter a value in points. With [single-key shortcuts enabled](index.md#manual-grading-using-the-web-user-interface), you can also press a tool's key while working in the editor.

![The page toolbar with Pen selected. Drawing tools appear on the left, followed by color, width, and text size controls.](annotation-tools.png)

| Tool          | Key   | How to use it                                                                                                                |
| ------------- | ----- | ---------------------------------------------------------------------------------------------------------------------------- |
| **Select**    | **V** | Click a mark to move or resize it. Drag a box around several marks or hold **Shift** while clicking to select more than one. |
| **Pen**       | **P** | Draw freehand with a mouse, stylus, or finger.                                                                               |
| **Highlight** | **H** | Drag over selectable text. For scans and drawings, start on blank space and highlight freehand.                              |
| **Rectangle** | **R** | Drag to box an area.                                                                                                         |
| **Ellipse**   | **O** | Drag to circle part of the work.                                                                                             |
| **Arrow**     | **A** | Drag from the tail to the point of the arrow.                                                                                |
| **Text**      | **T** | Add a note or comment on text.                                                                                               |
| **Emoji**     | **E** | Choose a stamp and size, then click to place it.                                                                             |

For a sideways image, select **Rotate image counterclockwise** to turn it 90° at a time. The student sees the rotation when you return marks on that image. Rotating an image by itself doesn't add student feedback.

### Change or clear marks

- Use **Select** to resize or move marks together. **Ctrl+A** (**Command+A** on Mac) selects all marks on the current page while this tool is active.
- To add a note to highlighted text, select the highlight and choose **Add comment** from **Selection**.
- Choose **Delete selected** from **Selection**, or press **Delete** or **Backspace**. Use **Undo** and **Redo** to step through changes to the current file. For keyboard shortcuts, use **Ctrl+Z** and **Ctrl+Shift+Z** (replace **Ctrl** with **Command** on Mac).
- If the **Documents** view contains just one page, choose **Clear annotations**. With multiple files or pages, open **Clear**. Choose **Clear annotations from this page** to keep marks on other pages. **Clear annotations from all pages** removes marks from every document and image in the view. To restore marks, use **Undo** in each affected file.

## Write and reuse comments

In a written answer, document, or image, **Existing comments** offers comments you've already used in that file, including on other pages. Type the beginning of a comment to narrow the list. Choosing an existing comment adds it immediately.

To format code in a code review comment, surround it with backticks. For example, typing `` `fib(n)` `` displays `fib(n)`.

In any annotation comment, use `$x^2$` for inline math or `$$\frac{a}{b}$$` for a displayed equation. Check the preview as you type.

## Link annotations to a rubric

Use a [rubric](index.md#creating-a-rubric-for-manual-grading) to show the student where a criterion applies. For example, if two functions repeat the same mistake, attach the same deduction to both places. The student sees the criterion in both places, and the deduction counts once.

- **From the grading panel**, drag an item onto a page, a passage, or a line of code. For a precise selection, select the text first and drop the item on it.
- **From a comment**, choose **Reference rubric item**, select a criterion, and save the comment. You can attach one student-visible item per comment.
- **From a drawing**, select the mark and open **Selection**. Choose the criterion under **Rubric evidence**, then select **Link to item**.

Saving the link checks the item in the grading panel. The student sees its description and any detailed explanation. Use the speech bubble labeled **Jump to linked comment** beside a rubric item to visit its marks. Select it again to cycle through the other locations, including in other files.

![The grading panel with a speech bubble next to each rubric item that has linked feedback.](grading_panel_with_rubrics.png)

!!! warning "Before unchecking a rubric item"

    Unchecking an item shows the comments that will be removed across all files if you confirm. Linked drawings stay in place and lose the reference.

    To keep a comment, open it, choose **Remove reference**, and save it before unchecking the item. For a drawing, choose **Unlink**. Removing a reference by itself leaves the rubric item checked.

## Return feedback

Completed marks save automatically and stay private to course staff until you grade the submission. Finish or cancel any open comment, review the score and overall feedback, then select **Grade** for the individual submission. Only files with marks appear in the [student's feedback](../student-guide/feedback.md). A marked-up PDF includes notes in the margins.

When you regrade, students continue to see the last submitted feedback until you select **Grade** again. To withdraw a file's feedback, remove its last mark and grade again. You can still [review earlier grades](index.md#reviewing-previous-grades).

## If something goes wrong

- **Missing Annotate button.** Check that you're on the latest submission, that your course supports file annotations, and that you have [Student Data Editor access](../course/index.md#student-data-access-roles). Files with duplicate names and unsupported formats can't be annotated.
- **A file won't open.** Select **Try again** or **Download original file**. A Word preview may differ from the original. Password-protected Word documents can't be previewed. For animated images, only the first frame appears.
- **A file is too large.** Code files and written answers can be up to 2 MiB each. Word documents, notebooks, and images can be up to 20 MiB each. Images have a 50-megapixel limit. The question's upload limit still applies.
- **A selection is too long.** In code and written answers, select up to 8,000 characters at a time. Each file supports up to 500 such marks. Keep individual comments to 4,000 characters.
- **A save fails or another grader changes the submission.** Keep the tab open and [review the warning in the grading panel](index.md#resolve-a-grading-conflict).
