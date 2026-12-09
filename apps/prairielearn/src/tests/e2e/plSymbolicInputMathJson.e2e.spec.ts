import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

import type { Locator, Page } from '@playwright/test';
import * as tmp from 'tmp-promise';

import type { CourseInstance } from '../../lib/db-types.js';
import { selectQuestionByQid } from '../../models/question.js';
import { syncCourse } from '../helperCourse.js';

import { expect, test } from './fixtures.js';

const parseErrorCases = [
  {
    latex: String.raw`\foo`,
    message: String.raw`'\foo' is not a recognized symbol.`,
  },
  {
    latex: String.raw`\frac{}{2}`,
    message: 'Fill in the empty box.',
  },
  {
    latex: '(x',
    message: "There is an unmatched '('.",
  },
  {
    latex: 'x+',
    message: "'+' is missing a value next to it.",
  },
  {
    latex: '@',
    message: "'@' cannot be used here.",
  },
] as const;

const backendErrorCases = [
  {
    name: 'formula editor parser error nodes',
    mathJson: ['Error', { str: 'unexpected-command' }, ['LatexString', { str: String.raw`\foo` }]],
    message: String.raw`Parse error: Formula editor parse error: unexpected-command: \foo`,
  },
  {
    name: 'structured parser error codes',
    mathJson: [
      'Error',
      ['ErrorCode', { str: 'unexpected-token' }, { str: '@' }],
      ['LatexString', { str: '@' }],
    ],
    message: 'Parse error: Formula editor parse error: unexpected-token: @',
  },
  {
    name: 'multiple nested parser errors',
    mathJson: [
      'Sequence',
      [
        'InvisibleOperator',
        'x',
        ['Error', { str: 'unexpected-command' }, ['LatexString', { str: String.raw`\left` }]],
      ],
      ['Error', { str: 'unexpected-delimiter' }, ['LatexString', { str: '(' }]],
    ],
    message: String.raw`Parse error: Formula editor parse errors: unexpected-command: \left; unexpected-delimiter: (`,
  },
  {
    name: 'disallowed set notation',
    mathJson: ['Add', ['Set', 1], 2],
    message:
      'Your answer contains set notation, but set notation is not allowed for this question.',
  },
  {
    name: 'arity conversion errors',
    mathJson: ['Power', 2],
    message: 'Parse error: Power expects exactly 2 arguments.',
  },
  {
    name: 'unexpected composition errors',
    mathJson: ['Rational', 'x'],
    message: 'Parse error: Could not parse submitted answer.',
  },
] as const;

async function createSymbolicInputQuestion(
  testCoursePath: string,
  questionFiles?: { html: string; server: string },
): Promise<{ cleanup: () => Promise<void>; qid: string }> {
  const questionDir = await tmp.dir({
    dir: path.join(testCoursePath, 'questions'),
    prefix: 'symbolicInputE2E',
    unsafeCleanup: true,
  });
  const questionPath = questionDir.path;
  const qid = path.basename(questionPath);

  await fs.writeFile(
    path.join(questionPath, 'info.json'),
    JSON.stringify(
      {
        uuid: randomUUID(),
        title: 'Symbolic input e2e',
        topic: 'Element',
        tags: ['e2e'],
        type: 'v3',
      },
      null,
      2,
    ),
  );
  await fs.writeFile(
    path.join(questionPath, 'question.html'),
    questionFiles?.html ??
      `
<pl-question-panel>
  <p>Enter symbolic expressions.</p>
</pl-question-panel>

<pl-symbolic-input
  aria-label="Raw symbolic expression"
  answers-name="raw"
  variables="x"
  correct-answer="x"
></pl-symbolic-input>

<pl-symbolic-input
  formula-editor="true"
  answers-name="editor"
  variables="x"
  correct-answer="x"
></pl-symbolic-input>

<pl-symbolic-input
  formula-editor="true"
  answers-name="sets-editor"
  allow-sets="true"
  correct-answer="{1}"
></pl-symbolic-input>
`,
  );
  if (questionFiles) {
    await fs.writeFile(path.join(questionPath, 'server.py'), questionFiles.server);
  }
  return { cleanup: questionDir.cleanup, qid };
}

async function openSymbolicInputPreview({
  courseInstance,
  page,
  testCoursePath,
  questionFiles,
}: {
  courseInstance: CourseInstance;
  page: Page;
  testCoursePath: string;
  questionFiles?: { html: string; server: string };
}): Promise<() => Promise<void>> {
  const questionDir = await createSymbolicInputQuestion(testCoursePath, questionFiles);
  await syncCourse(testCoursePath);

  const question = await selectQuestionByQid({
    qid: questionDir.qid,
    course_id: courseInstance.course_id,
  });

  await page.goto(
    `/pl/course_instance/${courseInstance.id}/instructor/question/${question.id}/preview`,
  );

  return async () => {
    await questionDir.cleanup();
    await syncCourse(testCoursePath);
  };
}

async function fillFormulaEditor(formulaEditor: Locator, latex: string): Promise<void> {
  await formulaEditor.evaluate((el, latex) => {
    (el as HTMLElement & { value: string }).value = latex;
    el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
  }, latex);
}

function getFormulaEditor(page: Page, name = 'editor'): Locator {
  return page.locator(`.pl-symbolic-input:has(input[name="${name}-latex"]) math-field`);
}

async function overrideNextSubmission(
  page: Page,
  fields: Record<string, string | null>,
): Promise<void> {
  // Override the payload after submit handlers refresh the editor's hidden inputs.
  await page.route(
    page.url(),
    async (route) => {
      expect(route.request().method()).toBe('POST');
      const body = new URLSearchParams(route.request().postDataJSON() as Record<string, string>);
      for (const [name, value] of Object.entries(fields)) {
        if (value === null) body.delete(name);
        else body.set(name, value);
      }
      await route.continue({ postData: body.toString() });
    },
    { times: 1 },
  );
}

async function showSubmittedErrorDetails(page: Page): Promise<void> {
  await page.getByRole('button', { name: /Save & Grade/ }).click();
  await expect(page.getByText('Invalid', { exact: true }).first()).toBeVisible();
  await page.getByRole('button', { name: 'More info…' }).first().click();
}

async function submitFormulaEditorMathJson(page: Page, rawMathJson: string): Promise<void> {
  await page.getByLabel('Raw symbolic expression').fill('x');
  await fillFormulaEditor(getFormulaEditor(page), 'x');
  await fillFormulaEditor(getFormulaEditor(page, 'sets-editor'), String.raw`\{1\}`);
  await overrideNextSubmission(page, { 'editor-json': rawMathJson });
  await showSubmittedErrorDetails(page);
}

test.describe('pl-symbolic-input', () => {
  test('grades products following bare logarithms', async ({
    page,
    testCoursePath,
    courseInstance,
  }) => {
    const cleanupQuestion = await openSymbolicInputPreview({
      courseInstance,
      page,
      testCoursePath,
      questionFiles: {
        html: `
<pl-symbolic-input
  answers-name="editor"
  formula-editor="true"
  variables="x"
  allow-sets="true"
  correct-answer="2*x+3"
></pl-symbolic-input>
`,
        server: '',
      },
    });

    try {
      const editor = getFormulaEditor(page);
      for (const latex of [
        String.raw`\frac{\ln4\cdot(2x+3)}{\ln4}`,
        String.raw`\frac{\ln4(2x+3)}{\ln4}`,
      ]) {
        await editor.click();
        await fillFormulaEditor(editor, latex);
        await editor.press('Tab');
        await expect(editor).not.toHaveClass(/is-invalid/);
        await page.getByRole('button', { name: 'Save & Grade', exact: true }).click();
        await expect(editor.locator('..').getByText('100%', { exact: true })).toBeVisible();
        await expect(page.getByText('Invalid', { exact: true })).toHaveCount(0);
      }
    } finally {
      await cleanupQuestion();
    }
  });

  for (const saveAction of ['Save only', 'Save & Grade']) {
    test(`does not warn about unsaved changes on ${saveAction} after an accessibility edit`, async ({
      page,
      testCoursePath,
      courseInstance,
    }) => {
      const cleanupQuestion = await openSymbolicInputPreview({
        courseInstance,
        page,
        testCoursePath,
        questionFiles: {
          html: `
<pl-symbolic-input
  answers-name="editor"
  formula-editor="true"
  variables="x"
  correct-answer="2*x+3"
></pl-symbolic-input>
`,
          server: '',
        },
      });

      try {
        const editor = getFormulaEditor(page);
        await editor.click();
        await editor.evaluate((element) => {
          // Accessibility APIs can change the value without dispatching an input event.
          (element as HTMLElement & { value: string }).value = '2x+3';
        });
        await expect(page.locator('input[name="editor-latex"]')).toHaveValue('');

        const dialogs: string[] = [];
        page.on('dialog', async (dialog) => {
          dialogs.push(dialog.type());
          await dialog.accept();
        });
        await page.getByRole('button', { name: saveAction, exact: true }).click();
        await expect(page.getByRole('heading', { name: 'Submitted answer' })).toBeVisible();
        await expect(page.locator('input[name="editor-latex"]')).toHaveValue('2x+3');
        expect(dialogs).toEqual([]);
        if (saveAction === 'Save & Grade') {
          await expect(editor.locator('..').getByText('100%', { exact: true })).toBeVisible();
        }
      } finally {
        await cleanupQuestion();
      }
    });
  }

  test('warns before navigating away from an unsaved formula editor edit', async ({
    page,
    testCoursePath,
    courseInstance,
  }) => {
    const cleanupQuestion = await openSymbolicInputPreview({
      courseInstance,
      page,
      testCoursePath,
    });

    try {
      const editor = getFormulaEditor(page);
      await editor.click();
      await editor.pressSequentially('x');
      await expect(page.locator('input[name="editor-latex"]')).toHaveValue('x');

      const dialogs: string[] = [];
      page.on('dialog', async (dialog) => {
        dialogs.push(dialog.type());
        await dialog.accept();
      });
      await page.goto('/pl');
      expect(dialogs).toEqual(['beforeunload']);
    } finally {
      await cleanupQuestion();
    }
  });

  test('restores initial values and legacy text in the formula editor', async ({
    page,
    testCoursePath,
    courseInstance,
  }) => {
    const cleanupQuestion = await openSymbolicInputPreview({
      courseInstance,
      page,
      testCoursePath,
      questionFiles: {
        html: `
<pl-symbolic-input
  answers-name="editor"
  formula-editor="true"
  variables="x"
  initial-value="x**2+"
  correct-answer="x**2+1"
></pl-symbolic-input>
`,
        server: '',
      },
    });

    try {
      const editor = getFormulaEditor(page);
      await expect(page.locator('input[name="editor-latex"]')).toHaveValue('x^2+');

      await editor.press('End');
      await editor.pressSequentially('1');
      await page.getByRole('button', { name: /Save & Grade/ }).click();

      await expect(editor.locator('..').getByText('100%', { exact: true })).toBeVisible();
      await expect(page.locator('input[name="editor-latex"]')).toHaveValue('x^2+1');

      // A legacy page submits only raw text, without LaTeX or MathJSON fields.
      await overrideNextSubmission(page, {
        'editor-latex': null,
        'editor-json': null,
        editor: 'x**2+2-',
      });
      await page.getByRole('button', { name: /Save & Grade/ }).click();
      await expect(page.locator('input[name="editor-latex"]')).toHaveValue('x^2+2-');

      await fillFormulaEditor(editor, '');
      await page.getByRole('button', { name: /Save & Grade/ }).click();
      await expect(page.getByText('Invalid', { exact: true }).first()).toBeVisible();
      await expect(page.locator('input[name="editor-latex"]')).toHaveValue('');
    } finally {
      await cleanupQuestion();
    }
  });

  test('grades custom functions entered through the formula editor', async ({
    page,
    testCoursePath,
    courseInstance,
  }) => {
    const cleanupQuestion = await openSymbolicInputPreview({
      courseInstance,
      page,
      testCoursePath,
      questionFiles: {
        html: `
<pl-symbolic-input
  answers-name="functions"
  formula-editor="true"
  variables="x"
  custom-functions="f,myfun"
  correct-answer="f(x)+myfun(x)"
></pl-symbolic-input>
`,
        server: '',
      },
    });

    try {
      const editor = getFormulaEditor(page, 'functions');
      const mathJson = page.locator('input[name="functions-json"]');
      const expected = JSON.stringify(['Add', ['f', 'x'], ['myfun', 'x']]);

      await fillFormulaEditor(editor, 'f(x)+myfun(x)');
      await expect(mathJson).toHaveValue(expected);

      await fillFormulaEditor(
        editor,
        String.raw`\operatorname{f}(x)+\operatorname{myfun}\left(x\right)`,
      );
      await expect(mathJson).toHaveValue(expected);

      await fillFormulaEditor(editor, '');
      await editor.pressSequentially('f(x)+myfun(x)');
      await expect(page.locator('input[name="functions-latex"]')).toHaveValue(
        /\\operatorname\{(?:\\mathrm\{)?myfun\}/,
      );
      await expect(mathJson).toHaveValue(expected);

      await page.getByRole('button', { name: /Save & Grade/ }).click();
      await expect(editor.locator('..').getByText('100%', { exact: true })).toBeVisible();
      await expect(page.getByText('Invalid', { exact: true })).toHaveCount(0);
    } finally {
      await cleanupQuestion();
    }
  });

  test('grades multi-character variables declared explicitly or inferred from correct answers', async ({
    page,
    testCoursePath,
    courseInstance,
  }) => {
    const cleanupQuestion = await openSymbolicInputPreview({
      courseInstance,
      page,
      testCoursePath,
      questionFiles: {
        html: `
<pl-symbolic-input
  answers-name="declared"
  formula-editor="true"
  variables="time,time2,x"
  correct-answer="time+time2+x"
></pl-symbolic-input>
<pl-symbolic-input
  answers-name="inferred"
  formula-editor="true"
></pl-symbolic-input>
<pl-symbolic-input
  answers-name="product"
  formula-editor="true"
  variables="a,ab,b"
  correct-answer="a*b"
></pl-symbolic-input>
`,
        server: `
import prairielearn as pl
import sympy

def generate(data):
    position, x = sympy.symbols("position x")
    data["correct_answers"]["inferred"] = pl.to_json(position + x)
`,
      },
    });

    try {
      const declared = getFormulaEditor(page, 'declared');
      const inferred = getFormulaEditor(page, 'inferred');
      const product = getFormulaEditor(page, 'product');
      await expect(
        declared.locator('..').getByRole('button', { name: 'Symbolic' }),
      ).toHaveAttribute('data-bs-content', /\btime2\b/);
      await expect(
        inferred.locator('..').getByRole('button', { name: 'Symbolic' }),
      ).not.toHaveAttribute('data-bs-content', /\bposition\b/);
      await fillFormulaEditor(declared, 'time+time2+x');
      await fillFormulaEditor(inferred, 'position+x');
      await fillFormulaEditor(product, String.raw`a\cdot b`);

      await expect(page.locator('input[name="declared-json"]')).toHaveValue(
        JSON.stringify(['Add', 'time', 'time2', 'x']),
      );
      await expect(page.locator('input[name="inferred-json"]')).toHaveValue(
        JSON.stringify(['Add', 'position', 'x']),
      );
      await expect(page.locator('input[name="product-json"]')).toHaveValue(
        JSON.stringify(['Multiply', 'a', 'b']),
      );

      await page.getByRole('button', { name: /Save & Grade/ }).click();
      for (const editor of [declared, inferred, product]) {
        await expect(editor.locator('..').getByText('100%', { exact: true })).toBeVisible();
      }
      await expect(page.getByText('Invalid', { exact: true })).toHaveCount(0);
    } finally {
      await cleanupQuestion();
    }
  });

  test('reports formula editor parse errors on blur without blocking submission', async ({
    page,
    testCoursePath,
    courseInstance,
  }) => {
    const cleanupQuestion = await openSymbolicInputPreview({
      courseInstance,
      page,
      testCoursePath,
    });

    try {
      await expect(page.locator('input[name="raw-json"]')).toHaveCount(0);
      await expect(page.locator('input[name="editor-json"]')).toHaveCount(1);
      let submitRequests = 0;
      page.on('request', (request) => {
        if (request.method() === 'POST' && request.url().includes('/preview')) submitRequests++;
      });

      const formulaEditor = getFormulaEditor(page);
      await expect(formulaEditor).toBeVisible();
      await expect(getFormulaEditor(page, 'sets-editor')).toBeVisible();

      // Simulate the editor losing focus, mirroring how fillFormulaEditor
      // simulates editing with a synthetic input event.
      const blurFormulaEditor = async (editor: Locator) => {
        await editor.evaluate((el) => el.dispatchEvent(new Event('blur')));
      };

      // No error feedback while the expression is being edited.
      await fillFormulaEditor(formulaEditor, String.raw`\foo`);
      await expect(page.getByText(String.raw`'\foo' is not a recognized symbol.`)).toBeHidden();
      await expect(formulaEditor).not.toHaveClass(/is-invalid/);

      // Errors are reported when the editor loses focus...
      await blurFormulaEditor(formulaEditor);
      await expect(page.getByText(String.raw`'\foo' is not a recognized symbol.`)).toBeVisible();

      // ...and cleared again as soon as the student resumes editing.
      await fillFormulaEditor(formulaEditor, 'x + 1');
      await expect(page.getByText(String.raw`'\foo' is not a recognized symbol.`)).toBeHidden();

      for (const { latex, message } of parseErrorCases) {
        await fillFormulaEditor(formulaEditor, latex);
        await blurFormulaEditor(formulaEditor);
        await expect(page.getByText(message)).toBeVisible();

        await fillFormulaEditor(formulaEditor, 'x + 1');
        await expect(page.getByText(message)).toBeHidden();
      }

      // Correcting a highlighted operator must clear its color, including on
      // the newly typed atom and when MathLive restores the edit from history.
      await fillFormulaEditor(formulaEditor, 'x+');
      await blurFormulaEditor(formulaEditor);
      await expect(formulaEditor).toHaveJSProperty('value', String.raw`x\textcolor{#dc3545}{+}`);
      await formulaEditor.press('End');
      await formulaEditor.press('1');
      await expect(formulaEditor).toHaveJSProperty('value', 'x+1');
      const restoreEdit = (command: 'undo' | 'redo') =>
        formulaEditor.evaluate(
          (el, command) =>
            (el as HTMLElement & { executeCommand(command: string): void }).executeCommand(command),
          command,
        );
      await restoreEdit('undo');
      await expect(formulaEditor).not.toHaveJSProperty('value', 'x+1');
      await restoreEdit('redo');
      await expect(formulaEditor).toHaveJSProperty('value', 'x+1');

      // Missing values always render a highlighted placeholder box, even when
      // the student deleted a slot's contents, and each error renders as its
      // own prompt.
      await fillFormulaEditor(formulaEditor, String.raw`\frac{}{}`);
      await blurFormulaEditor(formulaEditor);
      await expect(page.getByText('Fill in the empty box.')).toHaveCount(2);
      expect(
        await formulaEditor.evaluate((el) =>
          (el as HTMLElement & { getValue: (format: string) => string }).getValue('latex-unstyled'),
        ),
      ).toBe(String.raw`\frac{\placeholder{}}{\placeholder{}}`);
      await fillFormulaEditor(formulaEditor, 'x + 1');
      await expect(page.getByText('Fill in the empty box.')).toBeHidden();

      // Each editor validates on its own blur.
      await fillFormulaEditor(getFormulaEditor(page, 'sets-editor'), String.raw`\{1\}+2`);
      await expect(page.getByText('Expected a numeric expression.')).toBeHidden();
      await blurFormulaEditor(getFormulaEditor(page, 'sets-editor'));
      await expect(page.getByText('Expected a numeric expression.')).toBeVisible();

      // Validation never blocks submission: grading with parse errors present
      // submits, and the server reports the errors on the submission.
      await fillFormulaEditor(formulaEditor, String.raw`\foo`);
      await blurFormulaEditor(formulaEditor);
      await expect(page.getByText(String.raw`'\foo' is not a recognized symbol.`)).toBeVisible();
      await page.getByRole('button', { name: /Save & Grade/ }).click();
      await expect.poll(() => submitRequests).toBe(1);
      await expect(page.getByText('Invalid', { exact: true }).first()).toBeVisible();

      await fillFormulaEditor(formulaEditor, 'x+');
      await blurFormulaEditor(formulaEditor);
      await expect(formulaEditor).toHaveAccessibleErrorMessage(
        "'+' is missing a value next to it.",
      );
    } finally {
      await cleanupQuestion();
    }
  });

  for (const { name, mathJson, message } of backendErrorCases) {
    test(`reports backend ${name} on submit`, async ({ page, testCoursePath, courseInstance }) => {
      const cleanupQuestion = await openSymbolicInputPreview({
        courseInstance,
        page,
        testCoursePath,
      });

      try {
        await submitFormulaEditorMathJson(page, JSON.stringify(mathJson));
        await expect(page.getByText(message)).toBeVisible();
      } finally {
        await cleanupQuestion();
      }
    });
  }
});
