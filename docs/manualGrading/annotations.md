# Annotating submissions

Use **Annotate** to comment on code or writing, draw on a page, or show where a rubric item applies. PrairieLearn saves completed marks as you work. Other graders can see them right away. Select **Grade** to return the marks on all files together. Students see them when the assessment allows feedback.

## Choose a file

1. On the assessment's **Manual Grading** tab, open the submission you want to grade.
2. Find **Submitted files** at the bottom of the question card. Select **Annotate** or the filename to open the editor at that file.
3. [Comment on code or writing](#code-and-written-answers) or [mark up a document](#documents-and-images). The grading panel stays open beside your work.
4. Finish or cancel your last comment. Select **Back** to return to the question, **Next** to move on without returning feedback, or [**Grade** to return the marks](#return-feedback).

You can annotate the latest submission. For an earlier attempt, [open the annotations returned with that answer](index.md#reviewing-previous-grades).

| View          | Files you can annotate                                                                               |
| ------------- | ---------------------------------------------------------------------------------------------------- |
| **Text**      | Written answers from a rich-text editor, Python code (`.py`), and HTML source code (`.htm`, `.html`) |
| **Documents** | PDFs, Word documents (`.docx`), Jupyter notebooks (`.ipynb`), and JPEG, PNG, GIF, or WebP images     |

You'll see both headings in **Submitted files** only when both lists have files. For a file without an **Annotate** button, choose **Download** to review the original and use **Feedback** in the grading panel to comment on it.

### Move between files

Files appear in alphabetical order. Scroll to review them in sequence, or use the sidebar to jump to a filename in **Text** or a page thumbnail in **Documents**. Use the sidebar button in the toolbar to hide or show the list. A single text file or a single one-page document opens without a sidebar.

When both views are available, switch between them at the top of the editor. The counts in **Text (7)** and **Documents (4)** include only files you can annotate. Finish or cancel any open comment before switching. Switching views keeps your place and each file's undo history.

Use **Undo** and **Redo** to step through changes to the current file. In **Text**, the sidebar highlights the file these buttons affect. Finish or cancel an open comment first. The keyboard shortcuts are **Ctrl+Z** and **Ctrl+Shift+Z** (replace **Ctrl** with **Command** on Mac).

In **Submitted files**, each list shows up to 10 files at first. Select **Show all** to expand that list or **Show fewer files** to collapse it.

## Code and written answers

The **Text** view opens with **Comment** selected. Select the words or code you want to discuss, type your feedback, and choose **Add comment**. You can also [reference a rubric item](#link-annotations-to-a-rubric) with or without a written comment.

![A comment on “3 and 5” in explanation.response. The selected words appear above the comment field and the Reference rubric item button.](annotating-text.png)

- **Code.** Click a line number to select a whole line, or drag across line numbers to select a range. A comment on lines 2–4 appears below line 4 for both you and the student. Scroll horizontally to read long lines. To format inline code in a comment, surround it with backticks. For example, typing `` `fib(n)` `` displays `fib(n)`.
- **Written answers.** The comment box quotes your selection. To reopen a comment, select its marked passage, or use **Tab** to reach the passage and press **Enter**.

### Highlight, edit, or remove a mark

Choose **Highlight** and drag across text, code, or line numbers. The highlight saves immediately. Use the color circle beside **Highlight** to choose a color for new marks. Switch back to **Comment** to write comments on new selections.

Select a highlight to add a comment. To revise a comment, open its marked passage or choose **Edit** below the code. If marks overlap, use **Overlapping annotations** to choose one. Select **Save changes** or **Remove annotation**.

Use the eraser button to clear comments and highlights in **Text**. With one file, the button clears all its marks after you confirm. With several files, choose **Clear annotations from this file** or **Clear annotations from all files**. To restore marks, use **Undo** in each affected file.

## Documents and images

The **Documents** view opens with **Pen** selected. Scroll past the divider to move to the next file. Marks stay on the page where you start them. You and the student see the same page layout, so your notes stay next to the work they describe.

![The Documents toolbar with Pen selected. Rotate appears before Undo and Redo when viewing an image.](annotation-tools.png)

Use **Previous page** and **Next page** to move between pages. Page numbers restart with each file. The download icon below each thumbnail saves the entire original file without your marks.

Use **Zoom in**, **Zoom out**, or **Fit** below the pages to adjust the view. **Fit** shows the full page and both margins.

### Jupyter notebooks

In **Submitted files**, choose **Preview** to read the notebook or **Annotate** to mark up a PDF. Both show saved work without running the code.

The PDF includes code, Markdown, and saved outputs such as text and PNG or JPEG plots. Interactive outputs may appear as text or a placeholder. Images embedded in Markdown appear as descriptions or placeholders. If something looks incomplete, **Download** the original notebook.

### Add a note

In **Documents**, choose the **Text** tool (the **T** in the toolbar).

- **Place a note.** Click where you want it to appear.
- **Comment on a passage.** Drag across selectable text to attach a comment to those words.
- **Point to a detail.** Drag from the detail to an empty space and release. The arrow points back to where you started. Place the note in a side margin to keep the work readable.

Enter your feedback and choose **Add comment**. You can also press **Ctrl+Enter** (**Command+Enter** on Mac) to save or **Escape** to cancel. If you scroll away, the unfinished note stays on its original page. Finish or cancel it before editing another file.

To edit a note, choose **Select**, double-click the note, make your changes, and select **Save note**. Click once to **Add arrow** or **Remove arrow**. Drag the note to move it without moving the tip, or drag the blue handle to point the arrow elsewhere.

!!! tip "Make visual feedback accessible"

    Pair important drawings, handwritten marks, and color highlights with a typed note explaining what to change. Students can [read typed comments with a screen reader](../student-guide/accessibility.md#reading-feedback-with-a-keyboard-or-screen-reader).

### Draw and highlight

Choose a tool, then adjust **Ink color**, **Stroke width**, or **Text size**. To set a precise text size, enter a value in points. With [single-key shortcuts enabled](index.md#manual-grading-using-the-web-user-interface), you can also press a tool's key while working in the editor.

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

For a sideways image, select **Rotate image counterclockwise** to turn it 90° at a time. Students see the rotation when you return marks on that image. Rotation alone doesn't add a feedback link.

### Change or clear marks

- Use **Select** to resize or move marks together. **Ctrl+A** (**Command+A** on Mac) selects all marks on the current page while this tool is active.
- To add a note to highlighted text, select the highlight and choose **Add comment** from **Selection**.
- Choose **Delete selected** from **Selection**, or press **Delete** or **Backspace**.

For a single one-page file, choose **Clear annotations**. With multiple files or pages, open **Clear** and choose which marks to remove.

- **Clear annotations from this page** leaves the rest of the submission alone.
- **Clear annotations from all pages** removes marks from **every file in Documents**, including files above and below the current one. Marks in **Text** stay in place. To restore the marks, use **Undo** in each affected file.

## Write and reuse comments

For written answers, documents, and images, **Existing comments** offers comments you've already used in that file, including on other pages. Type the beginning of a comment to narrow the list. Choosing a comment adds it immediately.

In any annotation comment, use `$x^2$` for inline math or `$$\frac{a}{b}$$` for a displayed equation. Check the preview as you type.

## Link annotations to a rubric

Use a [rubric](index.md#creating-a-rubric-for-manual-grading) to show where a criterion applies. For example, if two functions repeat the same mistake, attach the same deduction to both places. The student sees the criterion in both places, and the deduction counts once.

- **From the grading panel**, drag an item onto a page, a passage, or a line of code. For a precise selection, select the text first and drop the item on it.
- **From a comment**, choose **Reference rubric item**, select a criterion, and save the comment. You can attach one student-visible item per comment.
- **From a drawing**, select the mark and open **Selection**. Choose the criterion under **Rubric evidence**, then select **Link to item**.

Saving the link checks the item in the grading panel. The student sees its description and any detailed explanation. Use **Jump to linked comment** (the speech bubble beside the item) to visit its marks. Select it again to cycle through the other locations, including in other files.

![The grading panel with a speech bubble next to each rubric item that has linked feedback.](grading_panel_with_rubrics.png)

!!! warning "Before unchecking a rubric item"

    If you confirm, PrairieLearn removes the item's linked comments from every file, including their highlights in **Text**. Standalone drawings and highlights in **Documents** stay in place and lose the reference.

    To keep a comment, open it, choose **Remove reference**, and save it before unchecking the item. For a drawing, choose **Unlink**. Removing a reference by itself leaves the rubric item checked.

## Return feedback

Finish or cancel any open comment, review the score and overall feedback, then select **Grade** for the individual submission. If you are grading a group of similar submissions, open the arrow beside **Grade** and choose **This instance question**. Grading the whole group leaves file feedback unchanged.

Students get a [feedback link](../student-guide/feedback.md) for each file with marks. A marked-up PDF includes notes in the margins. The student's original files stay unchanged.

When you regrade, students continue to see the previous feedback until you select **Grade** again. To withdraw a file's feedback, remove its last mark and grade again. You can still [review earlier grades](index.md#reviewing-previous-grades).

## If something goes wrong

- **Missing Annotate button.** Check that you're on the latest submission, that your course supports file annotations, and that you have [Student Data Editor access](../course/index.md#student-data-access-roles). Files with duplicate names and unsupported formats can't be annotated.
- **A file won't open.** Select **Try again** or **Download original file**. Password-protected Word documents can't be previewed. A Word preview may differ from the original. Only the first frame of an animated image appears.
- **A file is too large.** Code files and written answers can be up to 2 MiB each. Word documents, notebooks, and images can be up to 20 MiB each. Images have a 50-megapixel limit. Each document can have up to 1,000 pages. The question's upload limit still applies.
- **A selection is too long.** In code and written answers, select up to 8,000 characters at a time. Each file supports up to 500 such marks. Keep individual comments to 4,000 characters.
- **A save fails.** Keep the page open. Select **Retry autosave** beside the file or **Retry** in the grading panel. If another grader has made changes, [review the warning before continuing](index.md#resolve-a-grading-conflict).
