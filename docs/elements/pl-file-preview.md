# `pl-file-preview` element

Lists files submitted through `pl-file-editor`, `pl-file-upload`, `pl-rich-text-editor`, or a [workspace](../workspaces/index.md). Students can preview text files, source code, images, PDFs, and Jupyter notebooks. You can use this element with any grading method, including alongside [external grader results](pl-external-grader-results.md).

Place this element in the submission panel to show the original files in each **Submitted answer**. Students and graders can select **Show preview** for supported files. During manual grading, lists longer than 10 files show the first 10 alphabetically. Use **Search files** or **Show all** to find the rest.

Graders can still [annotate supported files](../manualGrading/annotations.md) and preview Jupyter notebooks in **Submitted files** if you omit this element. Students find returned marks in [**Feedback from the Course Staff**](../student-guide/feedback.md).

## Sample element

```html title="question.html"
<pl-submission-panel>
  <pl-file-preview></pl-file-preview>
</pl-submission-panel>
```

## Example implementations

- [element/fileEditor]
- [demo/autograder/codeEditor]

## See also

- [`pl-file-editor` to provide an in-browser code environment](pl-file-editor.md)
- [`pl-file-upload` to receive files as a submission](pl-file-upload.md)
- [`pl-external-grader-results` to include output from autograded code](pl-external-grader-results.md)
- [`pl-code` to display blocks of code with syntax highlighting](pl-code.md)
- [`pl-xss-safe` to display HTML or Markdown code provided by students](pl-xss-safe.md)

---

[demo/autograder/codeeditor]: https://github.com/PrairieLearn/PrairieLearn/tree/master/exampleCourse/questions/demo/autograder/codeEditor
[element/fileeditor]: https://github.com/PrairieLearn/PrairieLearn/tree/master/exampleCourse/questions/element/fileEditor
