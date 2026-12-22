# Submission file annotations

For grader instructions, see [Annotating submissions](../../../../../docs/manualGrading/annotations.md). For student instructions, see [Reviewing feedback](../../../../../docs/student-guide/feedback.md).

The `submission-file-annotations` feature lets staff annotate submitted documents, images, rich-text answers, and code files and return them with an individual manual grade. It is disabled by default. Enable it for a course through a feature grant, or locally with the existing `features` configuration or `options.devModeFeatures` course setting.

On the manual grading page, selecting a supported filename or **Annotate** opens the editor in the main column. Graders can download the original file from the list or the editor. The grading panel stays mounted as the grader opens, switches, or closes files. The URL query parameters `annotate` and `annotation_submission_id` identify the selected file and submission, so a refresh or shared link opens the same editor.

The page lists files from the selected submission's `submitted_answer._files`. Any producer of `_files` can supply a document. When **Submitted files** appears at the bottom of the question card, the manual grading stylesheet hides the duplicate `pl-file-upload` status list in the question and keeps upload errors visible. Each **Submitted answer** retains its `pl-file-preview` controls. Earlier attempts without a file preview still offer downloads.

The **Preview** button for Jupyter notebooks loads the original file for that attempt and the same renderer used by `pl-file-preview`. The dialog uses the element's asset URLs directly so it also works on questions without the element and in grading history. The separate **Annotate** action opens the saved PDF in **Documents**.

Annotation data stays separate from submitted answers and ordinary feedback. Files without a supported editor remain available for download. Staff with student-data edit permission can annotate supported files with unique filenames.

## Editors

PDFs, Word documents, Jupyter notebooks, and raster images use the same PDF.js editor and student viewer. The editor checks the source hash and page geometry before applying marks. Coordinates use the unzoomed PDF.js viewport. Rich-text answers and source code use the passage editor, which anchors feedback to text offsets.

The **Submitted files** panel and both editors sort files alphabetically by filename within **Text** and **Documents**. The sidebar and scrollable pane use the same order. Each file keeps its own revision and draft. The editor scrolls to the requested file and loads nearby files as the grader scrolls. Grading and navigation wait for all open drafts to save.

The **Documents** view lays out all PDF pages in one scrollable document. PDF.js draws nearby pages from each file’s saved PDF as the grader scrolls or zooms. Each annotation belongs to one page. An unfinished comment stays on its original page as the grader scrolls or jumps between pages.

Graders can edit a note in place and add or remove its arrow. Moving a note keeps the arrow tip fixed on the page. Dragging the tip changes the target without moving the note.

JPEG, PNG, GIF, and WebP uploads get a single-page PDF preview. The server checks the image format from its bytes, applies orientation, and renders one still (the first frame for GIF and WebP). Image input is limited to 20 MiB and 50 megapixels. The displayed page preserves the aspect ratio and embeds up to 4,096 pixels on the long edge. SVG is excluded. Image previews are generated locally and do not require the Word conversion service.

The page and rich-text editors suggest comments from the open file. Code review omits these suggestions and labels comments by line number or range.

In both views, dragging an item from the grading panel or choosing **Reference rubric item** attaches the criterion’s ID, description, and optional explanation to the annotation. The viewer and PDF export show the saved wording in a separate box below the mark, including after a rubric edit. The grading form checks the referenced item and counts it once across all files.

Unchecking a referenced item prompts for confirmation. After the open file finishes saving, the server checks all reviewed revisions under the submission lock. In one transaction it removes linked comments and detaches the criterion from standalone drawings, recording a new revision for each changed file. Students see the updated score and annotations only after the grader selects **Grade**.

On a PDF page, the box stays upright at 11 pt when a mark is resized or rotated. It can move above the mark near the bottom of the page. If the full rubric text would exceed even a full-width page, the box shows an excerpt and directs the student to the full item in submission feedback.

## Shared grading drafts

Enable `manual-grading-drafts` for a course to autosave individual manual grades, including questions without files. Enable `submission-file-annotations` as well for file markup. With just the annotation flag, staff still submit scores and written feedback through the grade form. Annotations always stay private until the grade is submitted.

The grading panel and file editor share one queue of writes. Each save sends the score inputs, selected rubric items, adjustment, and feedback. File edits send the changes to the affected annotations in the same request. A rubric removal saves the unchecked item and its consequences across files in one transaction. After a reload the server restores these values from `manual_grading_drafts`.

A submission has one shared grading revision. The base version also identifies the current grade, scoring configuration, and rubric. Each write locks the submission and checks both versions. A change to the underlying grade or rubric requires review. The server rejects a grade for an older attempt if the student has submitted a newer one. Group grading, AI grading, and grade imports run independently and never consume the draft.

Selecting **Grade** applies the saved draft through the usual scoring transaction. The corresponding `manual_grading_publications` record captures the resolved score, limits, feedback, and rubric wording under the grading job ID. **Discard changes** restores the annotations from the previous grade. For an ungraded submission, it clears all marks. Both actions clear the grade payload while retaining a higher revision so outstanding saves from an older tab cannot recreate the draft.

## File drafts

`submission_file_annotations` identifies a draft by submission ID, filename, format, and SHA-256 hash of the submitted bytes. It holds the annotation document, revision number, and grader provenance. Staff who can edit a submission share its drafts. Replacing a file with different bytes starts a separate draft.

`submission_file_annotation_renditions` stores one presentation per format and SHA-256 hash of the original bytes. For code, the syntax highlighting language also participates in that key. `submission_file_annotation_sources` links each submission and filename to the shared rendition. Concurrent opens of identical files share the first successful render. The server rechecks the submitted bytes before adding a link. Filenames, marks, rotations, and grades stay specific to each submission.

For documents, configure the private `fileStoreS3Bucket` and retain its `submission-file-annotations/` prefix for the lifetime of the submissions. Each PDF uses the key `submission-file-annotations/{kind}/{source_sha256}.pdf`. In development, the database name precedes the format so test cleanup can safely use the same bucket. The server preserves uploaded PDF bytes and converts Word documents, notebooks, and images once. Notebook PDFs omit the upload filename. PostgreSQL stores the object key, PDF fingerprint, and page geometry. Grader previews, student feedback, and grading history stream the same object through their respective access checks. Original downloads still use the submitted files. Rich text and source code keep their prepared content in PostgreSQL.

The server records the key before upload. Only linked renditions can be reused. The daily `cleanAnnotationRenditions` job removes renditions more than a day old when no submission or grading revision references them. It keeps the key locked until S3 confirms deletion so a concurrent upload to the same key is safe. A failed delete can be retried.

Draft APIs require the feature flag and student-data edit permission. They locate an unambiguous file in the authorized assessment question and course instance.

The editor autosaves each completed edit. It compares the current marks with the last acknowledged draft by annotation ID. Each request includes the original file hash, expected revision, and two lists. `upsert` contains new or edited marks with their page and final position in the drawing order. Passage annotations use a single list with a null page. `remove` contains deleted IDs. If a save is in progress, the editor waits for its revision before computing the next set of changes. Switching files, returning to the question, and submitting a grade also wait for outstanding saves.

When a grader rotates an image, the changes include `imageRotation` in clockwise degrees relative to the stored preview (0, 90, 180, or 270). A rotation saves even if there are no marks. Only files with marks appear in student feedback. The viewer and PDF export apply the saved rotation without changing the submitted image or its cached preview.

The server checks the revision under a lock, applies the changes, and validates the complete draft against the size limit and the source. For PDFs it checks the fingerprint and page geometry. For passages it verifies the selection offsets and quotes. A stale save returns a conflict and preserves the grader's local edits.

The draft row still stores the complete document. In the same transaction, the audit event records the affected annotations and any change in image rotation before and after the edit. An unchanged draft produces no new revision or audit event. Editing a draft leaves the answer, score, and grading timestamp unchanged.

## Submitting an individual grade

The grader must finish or cancel any open comment before submitting the grade.

The grade form records the name, kind, original hash, and draft revision for each marked file. Submitting the grade compares this set against the submission while holding its write lock. If a draft has changed, the grader can review the updated annotations and retry with their entered points, rubric selections, and feedback. The server records the score and feedback in the same transaction.

- `submission_file_annotation_publications` identifies the grading job for the feedback. If the grader clears all annotations, the next grade records an empty set of files.
- `submission_file_annotation_revisions` holds one annotation document per grading job, filename, and annotation kind. Each revision references the same immutable rendition across regrades of that file version.

With file annotations enabled, each individual grade records a new set of annotated files. Draft saves never change a revision recorded with a grade. If a grader clears the last mark on a file, the next individual grade removes that file from student feedback. Bulk score changes and AI grades leave the existing file feedback in place.

## Staff history

With `manual-grading-drafts` enabled, staff with student data view permission can open **Grading history** for the instance question. The page groups completed, undeleted manual grading jobs by submission. Jobs without a recorded snapshot show only the fields available on the job. Original downloads are scoped to their submission. Each historical viewer request, including PDF requests, checks both feature flags, staff access, and the instance question, submission, grading job, and file revision IDs. Students cannot select a historical grading job.

## Student feedback

The **Feedback from the Course Staff** card lists the annotated files for that submission, even when annotations are the only feedback. Rich-text answers show a list of quoted passages and comments. Code files show comments directly below the last selected line. The viewer keeps comment text out of source selections and copies. PDF, Word, notebook, and image submissions open in a read-only page viewer with a marked-up PDF download. The export preserves the original page content and flattens the added marks into each page. Marks in a side margin expand that side of the exported page so the feedback stays visible.

The feedback link, viewer, and PDF source use the student’s instance-question access rules. On each request, the viewer and PDF source verify that the file revision belongs to the grading job identified by the latest `submission_file_annotation_publications` record for that submission. They also check the variant, submission, feature flag, score visibility, and exam real-time grading setting. Superseded links stop working. A student who has already downloaded a copy keeps that copy.

Whole-exam scan ingestion, matching scans to students, and mapping pages or regions to questions are separate work.

## Supported submissions

The format is selected from the exact entry in `submitted_answer._files`. Duplicate filenames cannot be annotated. The ordinary submission download remains available for all files.

| Submitted file   | Grading and student feedback                                                                                                                                                                                                                                          |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PDF              | Store the submitted PDF unchanged and keep marks in page coordinates.                                                                                                                                                                                                 |
| DOCX             | On first open, convert the Word file to a PDF using the [private conversion service](docx-conversion.md). Store the exact PDF and use it for both draft annotations and student feedback. The converter can be offline after that first open.                         |
| Jupyter notebook | Convert an nbformat 4 `.ipynb` file to a PDF with selectable code, Markdown, and saved text or raster outputs. This requires local Playwright Chromium (`pnpm --filter @prairielearn/prairielearn exec playwright install chromium`).                                 |
| Image            | Convert JPEG, PNG, GIF, and WebP uploads to a single-page PDF preview.                                                                                                                                                                                                |
| Rich-text answer | [`pl-rich-text-editor`](../../../../../docs/elements/pl-rich-text-editor.md) sets `source` to `pl-rich-text-editor`, including for custom filenames. For compatibility with older answers, a file with no source and a `text/html` MIME type also opens as rich text. |
| Source code      | Recognize `.py`, `.htm`, and `.html` files by filename after checking for rich-text answers. HTML uploads open as literal source code.                                                                                                                                |

For code, the server decodes UTF-8, normalizes line endings, and uses Highlight.js to identify syntax tokens. The stored presentation contains the literal source and its token offsets. The viewer adds line numbers and wrapping independently of those offsets, so comments stay anchored across screen sizes. Code uses the same passage annotation format, validation, and rubric links as rich text.

Rich text uses a responsive reading view. The server prepares a bounded set of allowed text and formatting elements without passing submitted HTML to the browser. Formulas appear as source text, embedded media as text placeholders, and links as their text. The stored passage includes its exact quote and start and end positions in the prepared text, measured in UTF-16 code units. Comparing both the positions and the quote keeps repeated phrases distinct when the answer wraps or the same passage spans multiple formatting elements. Both readers use the saved presentation.

## Testing locally

Sync the test course and open **Annotated answers** in its Spring 2015 course instance. Submit the sample at `apps/prairielearn/src/tests/testSubmissionFiles/worksheet.docx` to **Word worksheet**, or type a formatted response into **Written explanation**. Enable `submission-file-annotations` and [configure the converter](docx-conversion.md) before opening a new Word preview.

On the manual grading page, annotate a file and reload it. Check the student's feedback before and after submitting the individual grade. For Word, compare the original download with the uploaded file, and verify that the marked-up download opens as a PDF. For rich text, complete both parts of **Written explanation**. With a practice rubric configured on the question, drag a criterion onto a passage in each file. Confirm the grading panel applies its points once, then select **Grade** with the second file open. Check that the student sees both marked passages in the feedback.

To test HTML uploads, submit `fib.py` and `index.html` to **Manual Grading: Fibonacci function, file upload**. Use a long Python file and select `index.html`. Check that the editor scrolls to the HTML source with `fib.py` above it. Leave a single-line comment in one file and a multiline comment in the other. Reload and confirm that both comments appear under the expected lines. Check that **Download** in the file list and the download link in the editor both return the original bytes.
