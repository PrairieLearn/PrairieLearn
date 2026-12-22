# `pl-file-preview` element

Lists files submitted through `pl-file-editor`, `pl-file-upload`, `pl-rich-text-editor`, or a [workspace](../workspaces/index.md). Students can preview text files, source code, images, PDFs, and Jupyter notebooks. You can use this element with any grading method, including alongside [external grader results](pl-external-grader-results.md).

Place this element in the submission panel to let students and graders preview the files in each **Submitted answer**. During manual grading, a long preview list shows the first 10 files alphabetically. Use **Search files** or **Show all** to find another file.

The **Submitted files** section on the manual grading page works independently of this element. Graders can preview Jupyter notebooks and [annotate notebooks and other supported files](../manualGrading/annotations.md) there even if you omit `pl-file-preview`.

## Sample element

```html
<pl-file-preview></pl-file-preview>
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
