# Content sharing

To allow instructors to share their course content with others and to avoid instructors needing to copy question files in between courses, PrairieLearn provides a way for questions from one course to be used in assessments in other courses.

## Using shared questions

You can use a shared question by referencing it from an assessment, or by copying it when source copying is allowed. A reference uses the question maintained in the source course; a copy is a separate question in your course that you can edit independently.

Referencing questions from another course requires question sharing to be enabled for your course. You can reference a question that is shared publicly with `"sharePublicly": true`, or one that is in a sharing set that has been shared with your course. A question that only has `"shareSourcePublicly": true` cannot be referenced; copy it instead.

### Using a question by reference

To refer to a question from another course, use the question ID (qid) prefixed by the `@` symbol and the sharing name of the other course. For example, to use the question `addNumbers` from the course with sharing name `test-course`, you would put `@test-course/addNumbers` into your `assessmentInfo.json`. In the context of the `assessmentInfo.json`, this may look like:

```json title="assessmentInfo.json"
{
  "zones": [
    {
      "title": "Question Sharing Example",
      "comment": "These are new questions created for this exam",
      "questions": [
        { "id": "addNumbers", "autoPoints": [10, 5, 3, 1, 0.5, 0.25] },
        { "id": "@test-course/addNumbers", "autoPoints": [10, 9, 7, 5] }
      ]
    }
  ]
}
```

If the referenced course or question doesn't exist, or the question isn't shared with your course, the assessment will have a sync error.

### Copying a shared question

When a question's source code is shared publicly with `"shareSourcePublicly": true`, you can make a copy to edit independently. On the question's public preview page, choose **Copy question** and select the destination course. You can copy into any course where you have editor permissions. Changes to your copy do not affect the source question, and later changes to the source are not automatically applied to your copy.

When you copy a question into another course, PrairieLearn records its source in `copiedFrom` and removes the copied `authors` list. This also applies to questions copied when adopting a course instance. Copying within the same course preserves existing authors and `copiedFrom`. Every copy, including one made within the same course, has `sharePublicly`, `shareSourcePublicly`, and `sharingSets` removed, so the copy is not shared until you share it again.

### Question-copy provenance

The optional `copiedFrom` field in a question's `info.json` identifies the question it was copied from:

```json title="info.json (partial)"
{
  "copiedFrom": "ed80830c-fd51-43e3-9f13-6a41e4c7dfd5/cbf5cbf2-6458-4f13-a418-aa4d2b1093ff/mechanics/newtonsThirdLaw"
}
```

The first UUID identifies the source course, and the second identifies the source question. Everything after the second UUID is optional text for readers, such as the source question's QID. Renaming that QID does not break the reference. A value containing just the two UUIDs is also valid.

If you copy a question that was itself copied, the new copy points to the question you copied directly. For example, copying from course A to B, then from B to C, records B's question as C's source.

You can edit or remove this field. It records the declared source of a copy; it does not verify authorship or grant access to the source question. It does not change the sharing-name syntax used to reference shared questions in assessments.

## Sharing questions

!!! info

    Sharing your own questions and assessments is a Beta feature. If your course is hosted on the official PrairieLearn server, you may request that question sharing be turned on for your course. If you administer your own PrairieLearn server, you should _not_ use question sharing at this time. In the future, question sharing may be supported across PrairieLearn servers, so turning on question sharing on unofficial servers at this point in time may lead to naming conflicts in the future.

### Sharing names

In order for another course to use questions from your course in their assessments, you must choose a _sharing name_ for your course that they will use as a prefix to your question IDs. No other course on the same PrairieLearn server can use the same sharing name. Sharing names must be 1–64 characters long and contain only ASCII letters, digits, hyphens, or underscores. It is recommended that you choose something short but descriptive. For example, if you're teaching a calculus course at a university that goes by the abbreviation "XYZ", then you could choose the sharing name "xyz-calculus". Then other courses will use questions from your course with the syntax `@xyz-calculus/qid`.

Course owners can choose or change the sharing name on the "Sharing" tab of the course settings page. This tab is only shown when question sharing is enabled for the course. An existing sharing name can be changed only while no question in the course is shared publicly (including source-code sharing) or included in a sharing set. This restriction protects references to shared questions in other courses, even if no other course is currently using them.

### Two ways to share: publicly or through "Sharing sets"

Questions can either be shared publicly so that anyone can preview the questions and use them in their course, or shared only to specific other courses using sharing sets.

Any question that is shared publicly will be considered as being published for free use under a Creative Commons license ([CC-BY-NC-ND](https://www.creativecommons.org/licenses/by-nc-nd/4.0/) for `"sharePublicly": true`, [CC-BY-NC](https://www.creativecommons.org/licenses/by-nc/4.0/) for `"shareSourcePublicly": true`). This license is granted in addition to the [User Content License](https://www.prairielearn.com/legal/terms#3-user-content-license-grant) described by the PrairieLearn Terms of Service. We recommend adding an `authors` field to the [metadata](question/overview.md#metadata-infojson) of shared questions to allow attribution of the original author(s).

### Sharing sets

Access to shared questions which are not shared publicly is controlled through **sharing sets**. A sharing set is a named set of questions which you can share to another course all at once. The sharing set system exists so that course owners may differentially share different sets of their questions. For example, an instructor may want to share some questions only with other courses in their department, and other questions with anyone using PrairieLearn. Sharing sets are created on the "Sharing" tab of the course settings page, or by adding them to the [`infoCourse.json` file](course/index.md#sharing-sets).

### Sharing a sharing set with another course

For security reasons, establishing the connection for one course to share questions with another course requires coordinated action by owners of the course sharing the questions (which we will refer to hereafter as the "sharing course") and the course that is using the questions that are being shared (which we will refer to hereafter as the "consuming course").

To allow someone to share their questions with your course, an owner of your course must provide them with the "Sharing Token" listed on the "Sharing" tab of your course settings page. Then an owner of the sharing course must use the sharing token which you provide to them to add your course as a consumer of one of their sharing sets. If you regenerate your sharing token, the old token can no longer be used to add your course to sharing sets, but sharing sets that your course has already been added to are not affected. There is currently no way to remove a consuming course from a sharing set.

### Client and server files

Questions that make use of `clientFilesQuestion` and `serverFilesCourse` will work as expected. Using `clientFilesCourse` in a question is not supported at this time.

If a sharing course attempts to share a question which accesses client or server files associated with a course instance or an assessment, the question will not work as expected because the consuming course can not use it within the context of the sharing course's course instance or assessment.

See the [client and server files documentation](clientServerFiles.md) for general information about client and server files.

Just as anyone with access to a question in your course can access any file in `clientFilesQuestion`, anyone with permissions to any of the questions you have shared from your course may also access these `clientFilesQuestion` files. This means that if you have any questions from your course that are publicly shared, anyone with access to the internet can access the `clientFilesQuestion` directories for these questions. Additionally, anyone with access to a question shared from your course will be able to access the client assets in your custom course elements, just as any students with access to your course can access the client assets in your custom course elements.

### Steps to share a question to a course, using a sharing set

**Note:** Once a question in a sharing set is used in an assessment in another course, the question cannot be renamed or deleted. It also cannot be removed from a sharing set while a course that was given access through that sharing set uses it in an assessment. This applies even if the question is also shared publicly. These restrictions prevent breaking the assessments of people who have used the shared question. Changes that violate them cause the course sync to fail.

1. On your course settings page, visit the "Sharing" tab.
2. Choose a sharing name for your course.
3. Create a sharing set on the "Sharing" tab, or by adding it to your course's `infoCourse.json` file.
4. Have an owner of the course you would like to share your question with visit the "Sharing" tab on their course settings page and provide you with their course's sharing token.
5. Use the provided sharing token to add the other instructor's course as a consumer of the sharing set you created.
6. Add the sharing set to the `sharingSets` list in the `info.json` file of the questions you would like to share, or select it on the question's settings page.
7. The course you have shared the question with may now use it by referencing it in their assessments.

### Steps to share a question publicly

**Note:** Once a publicly shared question is used in an assessment in another course, the question cannot be renamed, deleted, or un-publicly shared because doing so could break the assessments of people who have used the shared question. A question that is used in a publicly shared assessment in your own course also cannot be un-publicly shared unless it keeps `"shareSourcePublicly": true`. Changes that violate these restrictions cause the course sync to fail. Sharing the source code of a question may be un-done, but a question used in a publicly shared assessment must keep `"sharePublicly": true` or `"shareSourcePublicly": true` (see [Sharing assessments](#sharing-assessments)).

1. On your course settings page, visit the "Sharing" tab.
2. Choose a sharing name for your course.
3. Add `"sharePublicly": true` to the `info.json` file of questions you would like to share publicly, or check "Share publicly" on the question's settings page.
4. Optionally, add `"shareSourcePublicly": true` to the `info.json` file if you would like people to also be able to view and copy the source code of your question.
5. Anyone with a PrairieLearn account may preview your question, and any PrairieLearn course with question sharing enabled may now use it by referencing it in their assessments. A link to your course's public questions page is shown on the "Sharing" tab.

Questions with only `"shareSourcePublicly": true` can also be previewed by anyone with a PrairieLearn account, and their files can be viewed, downloaded, and copied, but other courses cannot reference them in assessments.

### Sharing restrictions

- Sharing settings (`sharePublicly`, `shareSourcePublicly`, and `sharingSets`) are only supported for v3 questions.
- [Draft questions](question/ai-generation.md) cannot be added to sharing sets or shared publicly.
- Every sharing set listed in a question's `sharingSets` must be declared in `infoCourse.json`.
- If question sharing is not enabled for your course, using any of these sharing settings, or `shareSourcePublicly` on an assessment or course instance, causes a sync error.
- A sharing set cannot be removed from `infoCourse.json` once it contains questions or has been shared with another course. See [Sharing sets](course/index.md#sharing-sets).

## Sharing assessments

You may also publicly share whole assessments, provided that every question referenced by the assessment is also publicly shared. When an assessment is shared, anyone with a PrairieLearn account can view its question list and its files, and the public URL for it can be found on the assessment settings page. Copying assessments into another course is done by copying a [shared course instance](#sharing-course-instances).

### Steps to share an assessment

1. Ensure that all questions on the assessment have `"sharePublicly": true` or `"shareSourcePublicly": true`. This is to enable others to copy your assessment into their course and maintain access to all of its questions. When a shared course instance is copied to another course, questions which only have `"shareSourcePublicly": true` will also be copied, while questions that have `"sharePublicly": true` will not be copied, instead the `infoAssessment.json` will reference the question in the sharing course.
2. Add `"shareSourcePublicly": true` to the `infoAssessment.json` file of the assessment that you would like to be publicly shared, or check "Share source publicly" on the assessment's settings page.

## Sharing course instances

If every assessment in a course instance is shared, the course instance can also be marked as publicly shared. When a course instance is shared, the public URL for it can be found on the course instance settings page. Anyone with a PrairieLearn account can copy a shared course instance, including its assessments, into a course where they have editor permissions. The copy does not keep `shareSourcePublicly` on the course instance or its assessments.

### Steps to share a course instance

1. Ensure that all assessments in the course instance have `"shareSourcePublicly": true`.
2. Add `"shareSourcePublicly": true` to the `infoCourseInstance.json` file of the course instance that you would like to be publicly shared, or check "Share source publicly" on the course instance's settings page.
