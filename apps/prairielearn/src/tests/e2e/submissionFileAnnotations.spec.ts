import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { basename, join } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { fileURLToPath } from 'node:url';

import type { Locator, Page } from '@playwright/test';
import { PDFDict, PDFDocument, PDFName } from 'pdf-lib';

import { dangerousFullSystemAuthz } from '../../lib/authz-data-lib.js';
import type { CourseInstance } from '../../lib/db-types.js';
import { updateAssessmentQuestionRubric } from '../../lib/manualGrading.js';
import { selectAssessmentQuestionByQuestionId } from '../../models/assessment-question.js';
import { selectAssessmentByTid } from '../../models/assessment.js';
import { ensureUncheckedEnrollment } from '../../models/enrollment.js';
import { selectQuestionByQid } from '../../models/question.js';
import { cleanTestAnnotationPdfs } from '../utils/annotation-pdfs.js';
import { getOrCreateUser } from '../utils/auth.js';

import { test as base, expect } from './fixtures.js';

const worksheetFile = fileURLToPath(
  new URL('../testSubmissionFiles/worksheet.docx', import.meta.url),
);
const gradeButton = { name: 'Grade', exact: true };

function waitForAnnotationSave(page: Page, content: string) {
  return page.waitForResponse(
    (response) =>
      response.ok() &&
      response.url().includes('submissionFileAnnotations.save') &&
      (response.request().postData() ?? '').includes(content),
    { timeout: 5_000 },
  );
}

async function signInStudent(
  page: Page,
  baseURL: string,
  courseInstance: CourseInstance,
  name: string,
) {
  const uid = `file-annotations-${name}@example.com`;
  const uin = `file-annotations-${name}`;
  const user = await getOrCreateUser({ name, uid, uin });
  await ensureUncheckedEnrollment({
    userId: user.id,
    courseInstance,
    authzData: dangerousFullSystemAuthz(),
    requiredRole: ['System'],
    actionDetail: 'implicit_joined',
  });
  await page
    .context()
    .addCookies([{ name: 'pl2_disable_auto_authn', value: 'true', url: baseURL }]);
  await page.goto('/pl/login');
  await page.getByLabel('UID', { exact: true }).fill(uid);
  await page.getByLabel('Name', { exact: true }).fill(name);
  await page.getByLabel('UIN', { exact: true }).fill(uin);
  await page.getByRole('button', { name: 'Dev Mode Login' }).click();
  await page.goto(`/pl/course_instance/${courseInstance.id}/assessments`);
}

const test = base.extend<{
  student: Page;
  openWithDocuments: (assessmentTid?: string) => Promise<void>;
}>({
  openWithDocuments: async ({ student, page, courseInstance }, use) => {
    let instanceQuestionId: string | undefined;
    await use(async (assessmentTid) => {
      instanceQuestionId = await openForGrading(student, page, courseInstance, assessmentTid);
    });
    if (instanceQuestionId) await cleanTestAnnotationPdfs(instanceQuestionId);
  },
  student: async ({ browser, baseURL, courseInstance }, use, testInfo) => {
    const student = await browser.newPage({ baseURL });
    await signInStudent(student, baseURL, courseInstance, testInfo.testId);
    await use(student);
    await student.close();
  },
});

async function uploadFiles(
  student: Page,
  files: Parameters<Locator['setInputFiles']>[0],
  lastFile: RegExp,
) {
  const chooser = student.waitForEvent('filechooser');
  await student.getByRole('button', { name: /drop files here/i }).click();
  await (await chooser).setFiles(files);
  await expect(student.locator('input[name^="_file_upload"]')).toHaveValue(lastFile);
  await student.getByRole('button', { name: /^Save( only)?$/ }).click();
}

async function submitWorksheet(student: Page, ...attachments: string[]) {
  await student.getByRole('link', { name: 'Annotated answers' }).click();
  await student.getByRole('link', { name: 'Word worksheet' }).click();
  await uploadFiles(student, [...attachments, worksheetFile], /worksheet\.docx/);
}

async function expectMarkedWorksheet(bytes: Uint8Array) {
  const marked = await PDFDocument.load(bytes);
  expect(marked.getPageCount()).toBe(1);
  const images = marked.getPage(0).node.Resources()?.lookupMaybe(PDFName.of('XObject'), PDFDict);
  expect(images?.keys()).toHaveLength(1);
}

async function saveComment(page: Page, text: string) {
  await Promise.all([
    waitForAnnotationSave(page, text),
    page.getByRole('button', { name: 'Add comment' }).click(),
  ]);
}

async function referenceRubricItem(popover: Locator) {
  await popover.getByRole('button', { name: 'Reference rubric item' }).click();
  await popover.getByRole('button', { name: 'Missing justification', exact: true }).click();
}

async function configureRubric(courseInstance: CourseInstance, tid: string, qid: string) {
  const assessment = await selectAssessmentByTid({
    course_instance_id: courseInstance.id,
    tid,
  });
  const question = await selectQuestionByQid({
    course_id: courseInstance.course_id,
    qid,
  });
  const aq = await selectAssessmentQuestionByQuestionId({
    assessment_id: assessment.id,
    question_id: question.id,
  });
  await updateAssessmentQuestionRubric({
    assessment,
    assessment_question_id: aq.id,
    authn_user_id: '1',
    use_rubric: true,
    replace_auto_points: false,
    starting_points: aq.max_manual_points!,
    min_points: 0,
    max_extra_points: 0,
    rubric_items: [
      {
        order: 0,
        points: -1,
        description: 'Missing justification',
        explanation: 'Show how you obtained the next term.',
        always_show_to_students: false,
      },
    ],
    grader_guidelines: null,
    tag_for_manual_grading: false,
  });
}

async function openForGrading(
  student: Page,
  grader: Page,
  courseInstance: CourseInstance,
  assessmentTid = 'hw21-annotatedAnswers',
) {
  const instanceQuestionId = basename(new URL(student.url()).pathname);
  const assessment = await selectAssessmentByTid({
    course_instance_id: courseInstance.id,
    tid: assessmentTid,
  });
  await grader.goto(
    `/pl/course_instance/${courseInstance.id}/instructor/assessment/${assessment.id}/manual_grading/instance_question/${instanceQuestionId}`,
  );
  return instanceQuestionId;
}

// The worker calls this HTTP service just as it would the configured Word converter.
const wordTest = test.extend<{
  wordConverter: { url: string; original: Buffer; calls: string[] };
}>({
  // oxlint-disable-next-line no-empty-pattern
  wordConverter: async ({}, use) => {
    const original = await readFile(worksheetFile);
    const preview = await PDFDocument.create();
    preview.addPage().drawText('Converted Word worksheet');
    const pdf = Buffer.from(await preview.save());
    const calls: string[] = [];
    const server = createServer(async (req, res) => {
      calls.push(`${req.method} ${req.url}`);
      if (!(await buffer(req)).includes(original)) {
        res.writeHead(422).end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/pdf' }).end(pdf);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      await use({ original, calls, url });
    } finally {
      await server[Symbol.asyncDispose]();
    }
  },
  configOverrides: async ({ wordConverter }, use) => {
    await use({ docxConversionUrl: wordConverter.url });
  },
});

wordTest(
  'grades a Word worksheet and graph separately after reviewing changes from another tab',
  async ({
    browser,
    student,
    page,
    baseURL,
    courseInstance,
    enableFeatureFlag,
    testCoursePath,
    wordConverter,
    openWithDocuments,
  }) => {
    await enableFeatureFlag('submission-file-annotations');
    await submitWorksheet(
      student,
      join(testCoursePath, 'questions/workspaceVSCode/workspace/fibonacci.py'),
      join(testCoursePath, 'questions/positionTimeGraph/clientFilesQuestion/graph.png'),
    );
    await openWithDocuments();
    const classmate = await browser.newPage({ baseURL });
    try {
      await signInStudent(classmate, baseURL, courseInstance, 'classmate');

      // Leave the grade form open while another tab changes the annotations.
      const grading = await page.context().newPage();
      const gradingUrl = page.url();
      await grading.goto(gradingUrl);
      await grading.getByRole('spinbutton', { name: /Manual points/i }).fill('3');
      await page.getByRole('link', { name: 'Annotate worksheet.docx' }).click();

      const pages = page.getByTestId('annotation-page');
      const graph = pages.first().getByTestId('annotation-paper');
      const worksheet = pages.last().getByTestId('annotation-paper');
      const thumbnail = (name: string) =>
        page.getByRole('button', { name: `Go to page 1 of ${name}` });
      await expect(worksheet).toBeInViewport();
      await expect(worksheet.getByTestId('pdf-text-layer')).toContainText(
        'Converted Word worksheet',
      );

      // Drag from the worksheet up across the divider into the graph.
      const [stroke] = await Promise.all([
        waitForAnnotationSave(page, '"pen"'),
        worksheet.dragTo(graph, {
          sourcePosition: { x: 60, y: 30 },
          targetPosition: { x: 100, y: await graph.evaluate((el) => el.clientHeight - 40) },
        }),
      ]);
      const { fileName, changes } = stroke.request().postDataJSON().json;
      expect(fileName).toBe('worksheet.docx');
      expect(changes.upsert).toMatchObject([{ page: 1 }]);
      const { y, points } = changes.upsert[0].annotation;
      expect(y + points.at(-1)).toBeGreaterThanOrEqual(0);

      await page.getByRole('button', { name: 'Text (T)', exact: true }).click();
      const note = page
        .getByRole('group', { name: 'Annotation note' })
        .getByRole('textbox', { name: 'Comment', exact: true });
      await thumbnail('worksheet.docx').click();
      await expect(worksheet).toBeInViewport();
      await worksheet.click({ position: { x: 80, y: 60 } });
      const comment = 'Explain the change using $x^2$.';
      await note.fill(comment);
      await saveComment(page, comment);

      const text = page.getByRole('button', { name: 'Text (1)', exact: true });
      const documents = page.getByRole('button', { name: 'Documents (2)', pressed: false });
      const redo = page.getByRole('button', { name: 'Redo', exact: true });
      await text.click();
      await expect(page.getByRole('article', { name: 'fibonacci.py' })).toBeVisible();
      await page.keyboard.press('Control+z');
      await documents.click();
      await expect(redo).toBeDisabled();
      await page.getByRole('button', { name: 'Undo', exact: true }).click();
      await text.click();
      await documents.click();
      await Promise.all([waitForAnnotationSave(page, comment), redo.click()]);

      await thumbnail('graph.png').click();
      await expect(graph).toBeInViewport();
      await graph.click({ position: { x: 80, y: 60 } });
      await note.fill('Label the axes.');
      await saveComment(page, 'Label the axes.');

      const grade = grading.getByRole('button', gradeButton);
      await grade.click();
      await expect(
        grading.getByRole('heading', { name: 'Review changed annotations' }),
      ).toBeVisible();
      await expect(grade).toBeDisabled();
      const feedback = student.getByRole('link', { name: 'View marked-up PDF: worksheet.docx' });
      await student.reload();
      await expect(feedback).toHaveCount(0);
      await expect(grading.getByRole('spinbutton', { name: /Manual points/i })).toHaveValue('3');
      await grading.getByRole('checkbox', { name: 'I have reviewed these file changes' }).check();
      await grade.click();
      await expect(grading).not.toHaveURL(gradingUrl);
      await student.reload();
      await feedback.click();
      const firstPage = student.getByRole('region', { name: 'Feedback on page 1' });
      await expect(firstPage).toContainText('Explain the change');
      await expect(firstPage.getByAltText('x^2', { exact: true })).toBeVisible();

      const word = student.getByRole('link', { name: 'Download original Word file' });
      expect(await (await student.request.get((await word.getAttribute('href'))!)).body()).toEqual(
        wordConverter.original,
      );
      const viewerUrl = student.url();
      const download = student.waitForEvent('download');
      await student.getByRole('button', { name: 'Download marked-up PDF' }).click();
      await expectMarkedWorksheet(await readFile(await (await download).path()));
      expect(wordConverter.calls).toEqual(['POST /forms/libreoffice/convert']);
      for (const url of [viewerUrl, viewerUrl + '/pdf']) {
        expect([403, 404]).toContain((await classmate.request.get(url)).status());
      }
      await student.getByRole('link', { name: 'Back to submission feedback' }).click();
      await student.getByRole('link', { name: 'View marked-up PDF: graph.png' }).click();
      await expect(firstPage).toContainText('Label the axes.');

      const clear = page.getByRole('button', { name: 'Clear', exact: true });
      await clear.click();
      page.once('dialog', (dialog) => dialog.accept());
      await Promise.all([
        waitForAnnotationSave(page, 'worksheet.docx'),
        waitForAnnotationSave(page, 'graph.png'),
        page.getByText('Clear annotations from all pages', { exact: true }).click(),
      ]);
      await expect(clear).toBeDisabled();

      await page.goto(new URL(gradingUrl).pathname);
      const files = page
        .getByTestId('submission-block')
        .getByRole('region', { name: 'Grading annotations' });
      await expect(files).toHaveCount(0);
      await enableFeatureFlag('manual-grading-drafts');
      await page.context().addCookies([
        {
          name: 'pl2_requested_course_instance_role',
          value: encodeURIComponent('Student Data Viewer'),
          url: baseURL,
        },
      ]);
      await page.reload();
      await expect(page.getByRole('link', { name: 'Annotate graph.png' })).toHaveCount(0);
      const graphButton = files.getByRole('button', { name: 'View annotations on graph.png' });
      await expect(graphButton).toBeHidden();
      await files.getByText('Grading annotations (2)').click();
      await expect(graphButton).toBeVisible();
      const [history] = await Promise.all([
        page.waitForEvent('popup'),
        files.getByRole('button', { name: 'View annotations on worksheet.docx' }).click(),
      ]);
      const pdf = history.getByLabel('worksheet-annotated.pdf');
      await expect(pdf).toHaveAttribute('type', 'application/pdf');
      const bytes = await pdf.evaluate(async (element: HTMLObjectElement) => {
        const response = await fetch(element.data);
        return Array.from(new Uint8Array(await response.arrayBuffer()));
      });
      await expectMarkedWorksheet(Uint8Array.from(bytes));
      await history.close();
      await page.getByRole('link', { name: 'View grading history' }).click();
      await expect(page.getByText(/This grade has an incomplete record/)).toBeVisible();
    } finally {
      await classmate.close();
    }
  },
);

test('saves a manual grade across reloads and navigation without file annotation', async ({
  student,
  page,
  courseInstance,
  enableFeatureFlag,
}) => {
  await enableFeatureFlag('manual-grading-drafts');
  await submitWorksheet(student);
  await openForGrading(student, page, courseInstance);
  const gradingUrl = page.url();
  const points = page.getByRole('spinbutton', { name: 'Manual points' });
  const feedback = page.getByRole('textbox', { name: /Feedback/ });
  const grade = page.getByRole('button', gradeButton);
  const status = page.getByRole('status', { name: 'Grading status' });
  await expect(status).toContainText('Ungraded');
  const firstNote = 'Check the sign in the second step.';
  await points.fill('2.5');
  await feedback.fill(firstNote);
  await expect(page.getByText('Draft saved', { exact: true })).toBeVisible();
  await page.reload();
  await expect(points).toHaveValue('2.5');
  await expect(feedback).toHaveValue(firstNote);

  await expect(status).toContainText('Pending changes');
  const otherTab = await page.context().newPage();
  await otherTab.goto(gradingUrl);
  const otherFeedback = otherTab.getByRole('textbox', { name: /Feedback/ });
  await expect(otherFeedback).toHaveValue(firstNote);
  const revisedNote = 'Check the signs in steps two and three.';
  await feedback.fill(revisedNote);
  await page.getByRole('button', { name: 'Next', exact: true }).click();
  await expect(page).not.toHaveURL(gradingUrl);
  await otherFeedback.fill('A competing edit');
  await expect(otherTab.getByRole('alert').filter({ hasText: /Reload to review/i })).toBeVisible();
  await page.goto(gradingUrl);
  await expect(points).toHaveValue('2.5');
  await expect(feedback).toHaveValue(revisedNote);

  await student.reload();
  await expect(student.getByText(revisedNote)).toHaveCount(0);
  await grade.click();
  await expect(page).not.toHaveURL(gradingUrl);
  await student.reload();
  await expect(student.getByText(revisedNote)).toBeVisible();
  await page.goto(gradingUrl);
  await expect(status).toContainText('Graded');
  await expect(grade).toBeDisabled();
  await feedback.fill('Private draft');
  await points.fill('1');
  await expect(page.getByText('Draft saved', { exact: true })).toBeVisible();
  await expect(status).toContainText('Pending changes');
  page.once('dialog', (dialog) => dialog.accept());
  await page.getByRole('button', { name: 'Discard changes' }).click();
  await expect(status).toContainText('Graded');
  await expect(feedback).toHaveValue(revisedNote);
  await expect(points).toHaveValue('2.5');
});

test('returns passage feedback and rubric evidence on two files from Manual Grading', async ({
  student,
  page,
  courseInstance,
  enableFeatureFlag,
}) => {
  await enableFeatureFlag('submission-file-annotations');
  await enableFeatureFlag('manual-grading-drafts');
  // Keep the rubric and the drop target side by side.
  await page.setViewportSize({ width: 1600, height: 1000 });
  await configureRubric(courseInstance, 'hw21-annotatedAnswers', 'manualGrade/writtenExplanation');
  await student.getByRole('link', { name: 'Annotated answers' }).click();
  await student.getByRole('link', { name: 'Written explanation' }).click();
  const inputs = student.locator('.ql-editor[contenteditable="true"]');
  await inputs.nth(1).fill('Two plus three gives five.');
  await inputs.first().fill('Add both terms.');
  await student.getByRole('button', { name: /^Save( only)?$/ }).click();
  await openForGrading(student, page, courseInstance);
  const submitted = page.getByRole('region', { name: 'Submitted files' });
  await submitted.getByRole('link', { name: 'Annotate explanation.response', exact: true }).click();
  const workedExample = page.getByRole('region', { name: 'example.response', exact: true });
  const answer = page.getByRole('article', { name: 'explanation.response', exact: true });
  const example = workedExample.getByRole('article').getByText('Two plus three gives five.');
  await expect(example).toBeVisible();

  const sentence = answer.getByText('Add both terms.');
  await sentence.selectText();
  const popover = page.getByRole('dialog', { name: 'Add a comment' });
  await expect(popover.locator('blockquote')).toHaveText('Add both terms.');
  const comment = 'Which two numbers give the next term?';
  const commentField = popover.getByRole('textbox', { name: 'Comment', exact: true });
  await commentField.fill(comment);
  const grade = page.getByRole('button', gradeButton);
  await grade.click();
  await expect(page.getByRole('alert').filter({ hasText: /finish or cancel/i })).toBeVisible();
  const criterion = page.getByRole('checkbox', { name: /Missing justification/ });
  await referenceRubricItem(popover);
  await expect(criterion).not.toBeChecked();
  await saveComment(page, comment);
  await expect(criterion).toBeChecked();
  await page.reload();
  await expect(criterion).toBeChecked();
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await submitted.getByRole('link', { name: 'Annotate example.response', exact: true }).click();
  await expect(example).toBeInViewport();
  const overallFeedback = page.getByRole('textbox', { name: /Feedback/ });
  await overallFeedback.fill('Good example. Explain the rule.');
  await expect(page.getByText('Draft saved', { exact: true })).toBeVisible();
  const rubricItem = page.locator('label[draggable="true"]', { has: criterion });
  await rubricItem.getByTitle('Drag onto the submission to add a comment').dragTo(example);
  const exampleMark = workedExample.getByRole('button', {
    name: 'Open annotation: Two plus three gives five.',
  });
  await expect(exampleMark).toBeVisible();
  const gradingUrl = page.url();
  await grade.click();
  await expect(page).not.toHaveURL(gradingUrl);

  await student.reload();
  const awardedPoints = student
    .getByRole('table', { name: 'Question score' })
    .getByTestId('awarded-points');
  await expect(awardedPoints).toHaveText('3');
  const feedbackLink = (name: string) =>
    student.getByRole('link', { name: `View annotated answer: ${name}` });
  const exampleFeedback = feedbackLink('example.response');
  const explanationFeedback = feedbackLink('explanation.response');
  const backToFeedback = student.getByRole('link', { name: 'Back to submission feedback' });
  await explanationFeedback.click();
  const passageFeedback = student.getByRole('region', { name: 'Passage feedback' });
  await passageFeedback.getByRole('link').filter({ hasText: comment }).click();
  const savedPopover = student.getByRole('dialog', { name: 'Passage annotation' });
  await expect(savedPopover).toContainText(comment);
  await expect(savedPopover.getByRole('note', { name: 'Referenced rubric item' })).toContainText(
    /Missing justification\s*Show how you obtained the next term\./,
  );
  await page.goto(gradingUrl);
  await expect(criterion).toBeChecked();
  page.once('dialog', (dialog) => dialog.dismiss());
  await criterion.click();
  await expect(criterion).toBeChecked();
  await expect(exampleMark).toBeVisible();
  const jump = page.getByRole('button', { name: 'Jump to linked comment', exact: true });
  await jump.click();
  await expect(popover.locator('blockquote')).toHaveText('Two plus three gives five.');
  await jump.press('Enter');
  await expect(page).toHaveURL(
    (url) => url.searchParams.get('annotate') === 'explanation.response',
  );
  await expect(commentField).toHaveValue(comment);
  await popover.getByRole('button', { name: 'Close annotation' }).click();
  await sentence.evaluate((element) => {
    const text = element.firstChild!;
    const start = text.textContent!.indexOf('both');
    window.getSelection()!.setBaseAndExtent(text, start, text, start + 'both'.length);
  });
  const newComment = 'Yes, include both terms.';
  await commentField.fill(newComment);
  await saveComment(page, newComment);
  page.once('dialog', (dialog) => dialog.accept());
  await criterion.click();
  await expect(criterion).not.toBeChecked();
  const revisedFeedback = 'Your example supports the rule.';
  await overallFeedback.fill(revisedFeedback);
  await expect(page.getByText('Draft saved', { exact: true })).toBeVisible();
  await page.reload();
  await expect(criterion).not.toBeChecked();
  await expect(overallFeedback).toHaveValue(revisedFeedback);
  await expect(answer.locator('mark')).toHaveText(['both']);
  await expect(example).toBeVisible();
  await expect(exampleMark).toHaveCount(0);
  await backToFeedback.click();
  await expect(exampleFeedback).toBeVisible();
  await expect(awardedPoints).toHaveText('3');
  const regradeUrl = page.url();
  await grade.click();
  await expect(page).not.toHaveURL(regradeUrl);
  await student.reload();
  await expect(awardedPoints).toHaveText('4');
  await expect(student.getByText(revisedFeedback)).toBeVisible();
  await expect(exampleFeedback).toHaveCount(0);
  const questionUrl = new URL(gradingUrl).pathname;
  await page.goto(questionUrl);
  const files = page
    .getByTestId('submission-block')
    .getByRole('region', { name: 'Grading annotations' });
  await files.getByText('Grading annotations (1)').click();
  const viewAnnotations = files.getByRole('button', {
    name: 'View annotations on explanation.response',
  });
  const panels = await page.request.get(`${questionUrl}/grading_rubric_panels`);
  expect((await panels.json()).submissionPanel).toContain(
    await viewAnnotations.getAttribute('href'),
  );
  const [viewer] = await Promise.all([page.waitForEvent('popup'), viewAnnotations.click()]);
  const feedback = viewer.getByRole('region', { name: 'Passage feedback' });
  await expect(feedback).toContainText(newComment);
  await expect(feedback).not.toContainText(comment);
  await viewer.close();

  await page.getByRole('link', { name: 'Grading history', exact: true }).click();
  const submission = page.getByRole('region', { name: 'Submission 1' });
  await expect(submission.getByText(/^Grade \d+$/)).toHaveText(['Grade 2', 'Grade 1']);
  const annotated = submission.getByRole('link', {
    name: 'View annotations on explanation.response',
  });
  await expect(annotated).toHaveCount(2);
  await annotated.last().click();
  const prior = page.getByRole('region', { name: 'Passage feedback' });
  await expect(prior).toContainText(comment);
  await expect(prior).not.toContainText(newComment);
  const unauthorized = await student.request.get(page.url(), { maxRedirects: 0 });
  expect([403, 404]).toContain(unauthorized.status());
});

function notebookFile(title: string) {
  const notebook = {
    nbformat: 4,
    nbformat_minor: 4,
    metadata: {},
    cells: [
      { cell_type: 'markdown', metadata: {}, source: [`## ${title}`] },
      {
        cell_type: 'code',
        metadata: {},
        execution_count: 1,
        source: 'print(fib(12))',
        outputs: [{ output_type: 'stream', name: 'stdout', text: ['144\n'] }],
      },
      { cell_type: 'markdown', metadata: {}, source: 'Check by hand.' },
    ],
  };
  return codeFile('notes.ipynb', JSON.stringify(notebook));
}

function codeFile(name: string, content: string) {
  return { name, mimeType: 'text/plain', buffer: Buffer.from(content) };
}

async function openCodeQuestion(student: Page, courseInstance: CourseInstance) {
  await configureRubric(courseInstance, 'hw9-internalExternalManual', 'manualGrade/codeUpload');
  await student.getByRole('link', { name: 'Homework for Internal, External, Manual' }).click();
  await student
    .getByRole('link', { name: 'Manual Grading: Fibonacci function, file upload' })
    .click();
}

test('returns annotations on a notebook and inline feedback on code files', async ({
  student,
  page,
  courseInstance,
  openWithDocuments,
  enableFeatureFlag,
}) => {
  await enableFeatureFlag('submission-file-annotations');
  await enableFeatureFlag('manual-grading-drafts');
  await openCodeQuestion(student, courseInstance);
  const html = '<article>\n  <h1>Example</h1>\n\n  <p>Explain the base cases.</p>\n</article>\n';
  await uploadFiles(
    student,
    [
      codeFile('fib.py', 'def fib(n):\n    return n\n'),
      codeFile('index.html', html),
      notebookFile('Fibonacci notes'),
    ],
    /notes\.ipynb/,
  );
  await openWithDocuments('hw9-internalExternalManual');
  const attempts = page.getByTestId('submission-block');
  const dialog = page.getByRole('dialog', { name: 'notes.ipynb' });
  await page.getByRole('button', { name: 'Preview notes.ipynb' }).click();
  await expect(dialog.getByRole('heading', { name: 'Fibonacci notes' })).toBeVisible();
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await page.getByRole('link', { name: 'Annotate notes.ipynb' }).click();
  const paper = page.getByTestId('annotation-paper');
  await expect(paper.getByTestId('pdf-text-layer')).toContainText(
    /Fibonacci notes.*fib\(12\).*144.*Check by hand/s,
  );
  await page.getByRole('button', { name: 'Text (T)', exact: true }).click();
  await paper.click({ position: { x: 80, y: 60 } });
  const note = 'Show the calculation.';
  await page
    .getByRole('group', { name: 'Annotation note' })
    .getByRole('textbox', { name: 'Comment', exact: true })
    .fill(note);
  await saveComment(page, note);
  await page.getByRole('button', { name: 'Text (2)' }).click();
  const pythonAnswer = page.getByRole('article', { name: 'fib.py' });
  const code = page.getByRole('article', { name: 'index.html' });
  await expect(code).toContainText('<h1>Example</h1>');
  const popover = page.getByRole('dialog', { name: /^Comment on lines? / });
  await page
    .getByRole('navigation', { name: 'Text', exact: true })
    .getByRole('button', { name: 'fib.py', exact: true })
    .click();
  await expect(pythonAnswer).toBeInViewport();
  await pythonAnswer.getByRole('button', { name: 'Select line 2' }).press('Enter');
  const pythonComment = 'Consider the other base case.';
  await popover.getByRole('textbox', { name: 'Comment', exact: true }).fill(pythonComment);
  await saveComment(page, pythonComment);
  const pythonNote = pythonAnswer.getByRole('note', { name: 'Comment on line 2' });
  await expect(pythonNote).toContainText(pythonComment);
  await pythonNote.getByRole('button', { name: 'Edit comment on line 2' }).click();
  await expect(popover.getByRole('textbox', { name: 'Comment', exact: true })).toHaveValue(
    pythonComment,
  );
  await popover.getByRole('button', { name: 'Close annotation' }).click();
  const headingNumber = code.getByRole('button', { name: 'Select line 2', exact: true });
  const paragraphNumber = code.getByRole('button', { name: 'Select line 4', exact: true });
  await paragraphNumber.dragTo(headingNumber);
  await expect(popover).toHaveAccessibleName('Comment on lines 2–4');
  const comment = 'Give an example after this heading.';
  await popover.getByRole('textbox', { name: 'Comment', exact: true }).fill(comment);
  await saveComment(page, comment);
  await page.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(code).not.toContainText(comment);
  await expect(pythonNote).toContainText(pythonComment);
  await page.getByRole('button', { name: 'Documents (1)' }).click();
  await page.getByRole('button', { name: 'Text (2)' }).click();
  await Promise.all([
    waitForAnnotationSave(page, comment),
    page.getByRole('button', { name: 'Redo', exact: true }).click(),
  ]);
  const passage = code.getByText('Explain the base cases.', { exact: true });
  await passage.selectText();
  const nestedComment = 'Specify both base cases for `fib(n)`, including $F_0=0$.';
  await popover.getByRole('textbox', { name: 'Comment', exact: true }).fill(nestedComment);
  await saveComment(page, nestedComment);
  await page.reload();
  await expect(pythonNote).toContainText(pythonComment);
  await passage.click();
  const overlaps = popover.getByRole('combobox', { name: 'Overlapping annotations' });
  await expect(overlaps.getByRole('option')).toHaveCount(2);
  const option = overlaps.getByRole('option', { name: comment });
  await overlaps.selectOption(await option.getAttribute('value'));
  await expect(popover).toHaveAccessibleName('Comment on lines 2–4');
  await popover.getByRole('button', { name: 'Close annotation' }).click();
  await page.getByRole('button', { name: 'Highlight', exact: true }).click();
  await Promise.all([
    waitForAnnotationSave(page, 'highlightColor'),
    code.getByRole('button', { name: 'Select line 5' }).click(),
  ]);
  const gradingUrl = page.url();
  await page.getByRole('button', gradeButton).click();
  await expect(page).not.toHaveURL(gradingUrl);
  await student.reload();
  await student.getByRole('link', { name: 'View marked-up PDF: notes.ipynb' }).click();
  await expect(student.getByRole('region', { name: 'Feedback on page 1' })).toContainText(note);
  await expect(student.getByRole('link', { name: 'Download original notebook' })).toBeVisible();
  await student.getByRole('link', { name: 'Back to submission feedback' }).click();
  await expect(student.getByRole('link', { name: 'View annotated answer: fib.py' })).toBeVisible();
  await student.getByRole('link', { name: 'View annotated answer: index.html' }).click();
  const result = student.getByRole('article', { name: 'Submitted answer' });
  await expect(result.getByRole('note', { name: 'Comment on lines 2–4' })).toContainText(comment);
  const gradedNote = result.getByRole('note', { name: 'Comment on line 4' });
  await expect(gradedNote.locator('code')).toHaveText('fib(n)');
  await expect(gradedNote.getByAltText('F_0=0', { exact: true })).toBeVisible();

  await student.getByRole('link', { name: 'Back to submission feedback' }).click();
  await uploadFiles(student, [codeFile('test_fib.py', 'assert fib(3) == 2')], /test_fib\.py/);
  await expect(student.getByTestId('submission-block')).toHaveCount(2);
  await page.goto(new URL(gradingUrl).pathname);
  await expect(attempts.first().getByRole('region', { name: 'Grading annotations' })).toHaveCount(
    0,
  );
  const graded = attempts.nth(1);
  await graded.getByRole('button', { name: 'Toggle submission details' }).click();
  await expect(graded.getByRole('button', { name: 'Show preview' })).toHaveCount(3);
  const files = graded.getByRole('region', { name: 'Grading annotations' });
  await files.getByText('Grading annotations (3)').click();
  await expect(files.getByRole('button', { name: 'View annotations on fib.py' })).toBeVisible();
  await expect(files.getByRole('button', { name: 'View annotations on index.html' })).toBeVisible();

  // Grading history has no question or element import map to supply notebook assets.
  await graded.getByRole('link', { name: 'View grading history' }).click();
  await page
    .getByRole('region', { name: 'Submission 1', exact: true })
    .getByRole('button', { name: 'Preview notes.ipynb' })
    .click();
  await expect(dialog.getByRole('heading', { name: 'Fibonacci notes' })).toBeVisible();
});

test('loads nearby code files and saves offscreen comments in a large submission', async ({
  student,
  page,
  courseInstance,
  openWithDocuments,
  enableFeatureFlag,
}) => {
  await enableFeatureFlag('submission-file-annotations');
  await enableFeatureFlag('manual-grading-drafts');
  await openCodeQuestion(student, courseInstance);
  const names = ['fib.py', ...Array.from({ length: 19 }, (_, i) => `module_${i + 10}.py`)];
  await uploadFiles(
    student,
    [
      ...names.map((name) =>
        codeFile(name, 'def fib(n): return n\n' + 'print(fib(7))\n'.repeat(60)),
      ),
      notebookFile('Module notes'),
    ],
    /notes\.ipynb/,
  );
  await openWithDocuments('hw9-internalExternalManual');

  const attempt = page.getByTestId('submission-block').first();
  const previews = attempt.getByRole('button', { name: 'Show preview' });
  await expect(previews).toHaveCount(10);
  await attempt.getByRole('button', { name: 'Show all 21 files' }).click();
  await expect(previews).toHaveCount(21);

  let loads = 0;
  page.on('request', (request) => {
    if (request.url().includes('submissionFileAnnotations.load')) loads++;
  });
  // The previous file grows from a loading card to 61 lines after the last file opens.
  let releaseNeighbor!: () => void;
  const neighbor = new Promise<void>((resolve) => {
    releaseNeighbor = resolve;
  });
  await page.route('**/submissionFileAnnotations.load*module_27.py*', async (route) => {
    await neighbor;
    await route.continue();
  });
  await page.getByRole('button', { name: 'Show all 20 files' }).click();
  await page.getByRole('link', { name: 'Annotate module_28.py' }).click();
  const file = (name: string) => page.getByRole('region', { name, exact: true });
  const last = file('module_28.py').getByRole('article');
  await expect(last).toBeInViewport();
  releaseNeighbor();
  await expect(file('module_27.py').getByRole('article')).toBeVisible();
  await expect(last).toBeInViewport();
  expect(loads).toBeLessThanOrEqual(4);

  const sidebar = page.getByRole('navigation', { name: 'Text', exact: true });
  const first = file('fib.py');
  const jumpToFirst = sidebar.getByRole('button', { name: 'fib.py', exact: true });
  await jumpToFirst.click();
  await expect(first.getByRole('article')).toBeInViewport();
  await first.getByRole('button', { name: 'Select line 2', exact: true }).click();
  const comment = page.getByRole('dialog', { name: 'Comment on line 2' });
  await referenceRubricItem(comment);
  await saveComment(page, 'Missing justification');
  const note = first.getByRole('note', { name: 'Comment on line 2' });
  await expect(note).toContainText('Missing justification');
  await sidebar.getByRole('button', { name: 'module_28.py', exact: true }).click();
  await expect(last).toBeInViewport();
  await expect(first.getByRole('article')).toHaveCount(0);
  await jumpToFirst.click();
  await expect(note).toContainText('Missing justification');
  await first.getByRole('article').press('Control+z');
  await expect(note).toHaveCount(0);
  await first.getByRole('article').press('Control+Shift+z');
  await expect(note).toContainText('Missing justification');

  // Next must retry a failed autosave with the revision from before the file scrolled away.
  const gradingUrl = page.url();
  const message = 'Remove the debug output.';
  await first.getByRole('button', { name: 'Select line 4', exact: true }).click();
  const second = page.getByRole('dialog', { name: 'Comment on line 4' });
  await second.getByRole('textbox', { name: 'Comment', exact: true }).fill(message);
  await page.route('**/submissionFileAnnotations.save', (route) => route.abort(), { times: 1 });
  await second.getByRole('button', { name: 'Add comment' }).click();
  await expect(first.getByRole('button', { name: 'Retry autosave' })).toBeVisible();
  await last.scrollIntoViewIfNeeded();
  await Promise.all([
    waitForAnnotationSave(page, message),
    page.getByRole('button', { name: 'Next', exact: true }).click(),
  ]);
  await expect(page).not.toHaveURL(gradingUrl);

  await page.goto(gradingUrl);
  await expect(last).toBeInViewport();
  await page.getByRole('button', { name: 'Jump to linked comment' }).click();
  await expect(comment).toBeVisible();
  await expect(note).toBeInViewport();
  await expect(first.getByRole('note', { name: 'Comment on line 4' })).toContainText(message);

  // Clear all must include the marked file even before the grader scrolls to it.
  await page.goto(gradingUrl);
  await expect(last).toBeInViewport();
  await page.getByRole('button', { name: 'Clear', exact: true }).click();
  page.once('dialog', (dialog) => dialog.accept());
  await Promise.all([
    waitForAnnotationSave(page, 'fib.py'),
    page.getByText('Clear annotations from all files', { exact: true }).click(),
  ]);
  await jumpToFirst.click();
  await expect(first.getByRole('article')).toBeInViewport();
  await expect(note).toHaveCount(0);
  await page.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(note).toContainText('Missing justification');
});
