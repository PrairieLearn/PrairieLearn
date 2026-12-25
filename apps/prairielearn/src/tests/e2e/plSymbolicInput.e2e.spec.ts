import type { Locator, Page } from '@playwright/test';

import type { CourseInstance } from '../../lib/db-types.js';
import { selectQuestionByQid } from '../../models/question.js';

import { expect, test } from './fixtures.js';

async function openSymbolicInputEditorQuestion(
  page: Page,
  courseInstance: CourseInstance,
): Promise<void> {
  const question = await selectQuestionByQid({
    qid: 'symbolicInputEditor',
    course_id: courseInstance.course_id,
  });

  await page.goto(
    `/pl/course_instance/${courseInstance.id}/instructor/question/${question.id}/preview`,
  );
}

async function fillFormulaEditor(formulaEditor: Locator, latex: string): Promise<void> {
  await formulaEditor.evaluate((el, latex) => {
    (el as HTMLElement & { value: string }).value = latex;
    el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
  }, latex);
}

async function expectPrefixInsertion(
  page: Page,
  formulaEditor: Locator,
  answersName: string,
  insert: () => Promise<void>,
): Promise<void> {
  await fillFormulaEditor(formulaEditor, '');
  await formulaEditor.press('3');
  await insert();
  await page.keyboard.press('y');

  await expect(page.locator(`input[name="${answersName}-latex"]`)).toHaveValue(/^3.*y.+$/);
}

test.describe('pl-symbolic-input formula editor', () => {
  test.beforeEach(async ({ page, courseInstance }) => {
    await openSymbolicInputEditorQuestion(page, courseInstance);
  });

  test('uses configured accessible labels for formula editors', async ({ page }) => {
    const explicitlyLabelledEditor = page.locator(
      '.pl-symbolic-input:has(input[name="x-latex"]) math-field',
    );
    await expect(explicitlyLabelledEditor).toHaveAttribute(
      'aria-label',
      'Symbolic expression for x',
    );
    expect(await explicitlyLabelledEditor.getAttribute('aria-labelledby')).toBeNull();

    const visiblyLabelledEditor = page.locator(
      '.pl-symbolic-input:has(input[name="z-latex"]) math-field',
    );
    await expect(visiblyLabelledEditor).toHaveAttribute(
      'aria-labelledby',
      /^pl-symbolic-input-.+-label$/,
    );
    const labelId = await visiblyLabelledEditor.getAttribute('aria-labelledby');
    await expect(page.locator(`[id="${labelId}"]`)).toBeVisible();
  });

  test('submits formula editor values changed without an input event', async ({ page }) => {
    const formulaEditor = page.locator('.pl-symbolic-input:has(input[name="x-latex"]) math-field');
    await expect(page.locator('input[name="x-json"]')).not.toHaveValue('');
    await formulaEditor.click();
    await formulaEditor.evaluate((element) => {
      // Accessibility APIs can update MathLive without emitting an input event.
      (element as HTMLElement & { value: string }).value = 'y';
    });

    await expect(page.locator('input[name="x"]')).toHaveValue('');
    await expect(page.locator('input[name="x-latex"]')).toHaveValue('');

    // Regression: updating hidden fields after the unload tracker ran prompted on save.
    const dialogs: string[] = [];
    page.on('dialog', async (dialog) => {
      dialogs.push(dialog.type());
      await dialog.accept();
    });
    const requestPromise = page.waitForRequest(
      (request) =>
        request.method() === 'POST' && request.postData()?.includes('__action=grade') === true,
    );
    await page.getByRole('button', { name: /Save & Grade/ }).click();

    const request = await requestPromise;
    const body = request.postDataJSON() as Record<string, string>;
    expect(body.x).toBe('y');
    expect(body['x-latex']).toBe('y');
    expect(body['x-json']).toBe(JSON.stringify('y'));
    await expect(page.getByRole('heading', { name: 'Submitted answer' })).toBeVisible();
    expect(dialogs).toEqual([]);
  });

  test('keeps the hidden LaTeX input empty for whitespace-only formula editor output', async ({
    page,
  }) => {
    const formulaEditor = page.locator('.pl-symbolic-input:has(input[name="x-latex"]) math-field');
    await formulaEditor.evaluate((element) => {
      const field = element as HTMLElement & { getValue(format: string): string };
      const originalGetValue = field.getValue.bind(field);
      field.getValue = (format: string) =>
        format === 'latex' ? '\n                \n            ' : '';
      field.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      field.getValue = originalGetValue;
    });

    await expect(page.locator('input[name="x-latex"]')).toHaveValue('');
  });

  test('keeps preceding content outside typed square roots and absolute values', async ({
    page,
  }) => {
    const formulaEditor = page.locator('.pl-symbolic-input:has(input[name="x-latex"]) math-field');
    await expect(formulaEditor).toBeVisible();

    await fillFormulaEditor(formulaEditor, '');
    for (const key of '3sqrty') await formulaEditor.press(key);
    await expect(page.locator('input[name="x-latex"]')).toHaveValue(/^3\\sqrt/);

    await fillFormulaEditor(formulaEditor, '');
    for (const key of '3|y') await formulaEditor.press(key);
    await expect(page.locator('input[name="x-latex"]')).toHaveValue(/^3.*y.+$/);

    await fillFormulaEditor(formulaEditor, '');
    for (const key of '3|y/2') await formulaEditor.press(key);
    await expect(page.locator('input[name="x-latex"]')).toHaveValue(
      String.raw`3\left|\frac{y}{2}\right|`,
    );
    await expect(page.locator('input[name="x"]')).toHaveValue('3|(y)/(2)|');
  });

  test('recognizes typed function and set shortcuts before validating them', async ({ page }) => {
    const functions = page.getByLabel('Symbolic expression for x', { exact: true });
    await functions.pressSequentially('asin(y)+atan2(1,1)');
    await expect(page.locator('input[name="x-json"]')).toHaveValue(
      JSON.stringify(['Add', ['Arcsin', 'y'], ['Arctan2', 1, 1]]),
    );

    // MathLive wraps typed function names in upright text, including single-letter names.
    const custom = page.locator(
      '.pl-symbolic-input:has(input[name="custom_function-json"]) math-field',
    );
    await custom.pressSequentially('f(x)+beef(x)');
    await expect(page.locator('input[name="custom_function-json"]')).toHaveValue(
      JSON.stringify(['Add', ['f', 'x'], ['beef', 'x']]),
    );

    const noTrig = page.locator('.pl-symbolic-input:has(input[name="no_trig-json"]) math-field');
    await noTrig.pressSequentially('sin(x)');
    await expect(page.locator('input[name="no_trig-json"]')).toHaveValue('["Sin","x"]');
    await noTrig.press('Tab');
    await expect(
      page.getByText('Trigonometric functions are not allowed in this answer.'),
    ).toBeVisible();

    const sets = page.getByLabel('Set notation expression', { exact: true });
    await sets.pressSequentially('{1}&');
    await expect(page.locator('input[name="interval_notation-latex"]')).toHaveValue(/\\cap$/);
    await sets.pressSequentially('{2}');
    await expect(page.locator('input[name="interval_notation-json"]')).toHaveValue(
      JSON.stringify(['Intersection', ['Set', 1], ['Set', 2]]),
    );
  });

  test('keeps preceding content outside square roots inserted from the context menu', async ({
    page,
  }) => {
    const formulaEditor = page.locator('.pl-symbolic-input:has(input[name="x-latex"]) math-field');
    await expect(formulaEditor).toBeVisible();
    await formulaEditor.press('3');
    await formulaEditor.click({ button: 'right' });
    await page.getByRole('menuitem', { name: /√/ }).click();

    await expect(page.locator('input[name="x-latex"]')).toHaveValue(/^3\\sqrt/);
  });

  test('keeps preceding content outside virtual keyboard prefix functions', async ({ page }) => {
    const formulaEditor = page.locator('.pl-symbolic-input:has(input[name="x-latex"]) math-field');
    await expect(formulaEditor).toBeVisible();
    await formulaEditor.getByRole('button', { name: /Toggle Virtual Keyboard/ }).click();

    const absoluteValue = /^\\left\|\{#0\}\\right\|$/;
    const cases = [/sqrt/, absoluteValue, /operatorname\{sin\}/];

    for (const label of cases) {
      await expectPrefixInsertion(page, formulaEditor, 'x', async () => {
        await page.getByLabel(label).click();
      });
    }

    await fillFormulaEditor(formulaEditor, '');
    await page.getByLabel(absoluteValue).click();
    await page.keyboard.type('y/2');
    await expect(page.locator('input[name="x-latex"]')).toHaveValue(
      String.raw`\left|\frac{y}{2}\right|`,
    );
    await expect(page.locator('input[name="x"]')).toHaveValue('|(y)/(2)|');

    await expectPrefixInsertion(page, formulaEditor, 'x', async () => {
      await page.getByLabel(/operatorname\{sin\}/).dispatchEvent('pointerdown', {
        button: 0,
        isPrimary: true,
        pointerId: 1,
        pointerType: 'mouse',
      });

      const variants = page.locator('.MLK__variant-panel.is-visible .item');
      await expect(variants).toHaveCount(4);
      await variants.first().dispatchEvent('pointerup', {
        button: 0,
        isPrimary: true,
        pointerId: 1,
        pointerType: 'mouse',
      });
    });
  });

  test('keeps preceding content outside natural log when configured', async ({ page }) => {
    const formulaEditor = page.locator(
      '.pl-symbolic-input:has(input[name="lnx-latex"]) math-field',
    );
    await expect(formulaEditor).toBeVisible();
    await formulaEditor.getByRole('button', { name: /Toggle Virtual Keyboard/ }).click();

    await expectPrefixInsertion(page, formulaEditor, 'lnx', async () => {
      await page.getByLabel(/operatorname\{ln\}/).click();
    });
  });

  test('keeps multiplication outside bare logarithm arguments', async ({ page }) => {
    const formulaEditor = page.locator(
      '.pl-symbolic-input:has(input[name="lnx-latex"]) math-field',
    );
    const mathJson = page.locator('input[name="lnx-json"]');
    // Regression: a factor after a bare logarithm was swallowed into the argument.
    for (const { latex, expected } of [
      { latex: String.raw`\ln 4\cdot x`, expected: ['Multiply', ['Ln', 4], 'x'] },
      {
        latex: String.raw`\ln 2x(x+1)`,
        expected: [
          'InvisibleOperator',
          ['Ln', ['InvisibleOperator', 2, 'x']],
          ['Delimiter', ['Add', 'x', 1]],
        ],
      },
      {
        latex: String.raw`\ln 8(x+1)^2`,
        expected: ['InvisibleOperator', ['Ln', 8], ['Power', ['Delimiter', ['Add', 'x', 1]], 2]],
      },
      { latex: String.raw`\ln(4\cdot x)`, expected: ['Ln', ['Multiply', 4, 'x']] },
    ]) {
      await fillFormulaEditor(formulaEditor, latex);
      await expect(mathJson).toHaveValue(JSON.stringify(expected));
    }
  });

  test('parses multi-letter variables without revealing inferred names in help', async ({
    page,
  }) => {
    const declared = page.getByLabel('Declared variables', { exact: true });
    const inferred = page.getByLabel('Inferred variables', { exact: true });
    await fillFormulaEditor(declared, 'time+time2');
    await fillFormulaEditor(inferred, 'position+x');
    await expect(page.locator('input[name="declared-json"]')).toHaveValue(
      JSON.stringify(['Add', 'time', 'time2']),
    );
    await expect(page.locator('input[name="inferred-json"]')).toHaveValue(
      JSON.stringify(['Add', 'position', 'x']),
    );
    await expect(declared.locator('..').getByRole('button', { name: 'Symbolic' })).toHaveAttribute(
      'data-bs-content',
      /\btime2\b/,
    );
    await expect(
      inferred.locator('..').getByRole('button', { name: 'Symbolic' }),
    ).not.toHaveAttribute('data-bs-content', /\bposition\b/);
  });

  test('restores unfinished initial values without overwriting legacy or blank answers', async ({
    page,
  }) => {
    const editor = page.getByLabel('Inferred variables', { exact: true });
    const latex = page.locator('input[name="inferred-latex"]');
    await expect(latex).toHaveValue('x^2+');

    // A legacy page submits only raw text, without LaTeX or MathJSON fields.
    await page.route(
      page.url(),
      async (route) => {
        const body = new URLSearchParams(route.request().postData()!);
        body.delete('inferred-latex');
        body.delete('inferred-json');
        body.set('inferred', 'x**2+2-');
        await route.continue({ postData: body.toString() });
      },
      { times: 1 },
    );
    await page.getByRole('button', { name: 'Save only' }).click();
    await expect(latex).toHaveValue('x^2+2-');

    await fillFormulaEditor(editor, '');
    await page.getByRole('button', { name: 'Save only' }).click();
    await expect(page.getByRole('heading', { name: 'Submitted answer 2' })).toBeVisible();
    await expect(latex).toHaveValue('');
  });

  test('reports errors on blur, not while typing, and still submits invalid answers', async ({
    page,
  }) => {
    const editor = page.getByLabel('Symbolic expression for x', { exact: true });
    const missing = "'+' is missing a value next to it.";
    await editor.pressSequentially('y+');
    await expect(editor).not.toHaveClass(/is-invalid/);
    await editor.press('Tab');
    await expect(editor).toHaveAccessibleErrorMessage(missing);
    await expect(editor).toHaveJSProperty('value', String.raw`y\textcolor{#dc3545}{+}`);

    // Regression: redo restored the error color on both the operator and the new operand.
    await editor.press('End');
    await editor.press('1');
    await expect(editor).toHaveJSProperty('value', 'y+1');
    await expect(page.getByText(missing)).toBeHidden();
    const restoreEdit = (command: 'undo' | 'redo') =>
      editor.evaluate(
        (el, command) =>
          (el as HTMLElement & { executeCommand(command: string): void }).executeCommand(command),
        command,
      );
    await restoreEdit('undo');
    await expect(editor).not.toHaveJSProperty('value', 'y+1');
    await restoreEdit('redo');
    await expect(editor).toHaveJSProperty('value', 'y+1');

    await fillFormulaEditor(editor, String.raw`\frac{}{}`);
    await editor.blur();
    await expect(page.getByText('Fill in the empty box.')).toHaveCount(2);
    await page.getByRole('button', { name: 'Save & Grade', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Submitted answer' })).toBeVisible();

    // Regression: a server error used to remove the editor's live feedback region.
    await fillFormulaEditor(editor, 'y+');
    await editor.press('Tab');
    await expect(editor).toHaveAccessibleErrorMessage(missing);
  });
});

test.describe('pl-symbolic-input unicode multiplication keys', () => {
  test.beforeEach(async ({ page, courseInstance }) => {
    await openSymbolicInputEditorQuestion(page, courseInstance);
  });

  test('inserts unicode multiplication keys as \\cdot', async ({ page }) => {
    const formulaEditor = page.locator('.pl-symbolic-input:has(input[name="x-latex"]) math-field');
    await expect(formulaEditor).toBeVisible();

    // Bullet (e.g. Option+8 on macOS), bullet operator, and asterisk operator.
    // Playwright can't press non-ASCII keys, so dispatch the keydown directly.
    for (const key of ['•', '∙', '∗']) {
      await fillFormulaEditor(formulaEditor, '');
      await formulaEditor.press('2');
      await formulaEditor.evaluate((el, key) => {
        el.shadowRoot
          ?.querySelector('[part="keyboard-sink"]')
          ?.dispatchEvent(
            new KeyboardEvent('keydown', { key, bubbles: true, composed: true, cancelable: true }),
          );
      }, key);
      await page.keyboard.press('y');

      await expect(page.locator('input[name="x-latex"]')).toHaveValue(/^\{2\}\\cdot y$/);
      await expect(page.locator('input[name="x"]')).toHaveValue('2 * y');
    }
  });
});

test('does not mark restored formula editor answers as unsaved', async ({
  page,
  courseInstance,
}) => {
  await page.addInitScript(() => {
    // Ensure the form captures its initial state before the element populates its hidden inputs.
    Object.defineProperty(window, 'PLSymbolicInput', {
      configurable: true,
      get: () => undefined,
      set(initialize: (uuid: string) => void) {
        Object.defineProperty(window, 'PLSymbolicInput', {
          configurable: true,
          writable: true,
          value: (uuid: string) => {
            const formulaEditor = document.getElementById(`symbolic-input-${uuid}`)!;
            const form = formulaEditor.closest<HTMLFormElement>('form.question-form')!;
            const initializeAfterBaselineCapture = () => {
              initialize(uuid);
              formulaEditor.dataset.testInitialized = 'true';
            };

            // The asynchronous handoff is essential to exercise deferred initialization,
            // but should not depend on how the unload tracker schedules baseline capture.
            if (form.dataset.originalFormData !== undefined) {
              initializeAfterBaselineCapture();
              return;
            }
            const observer = new MutationObserver(() => {
              observer.disconnect();
              initializeAfterBaselineCapture();
            });
            observer.observe(form, {
              attributes: true,
              attributeFilter: ['data-original-form-data'],
            });
          },
        });
      },
    });
  });
  await openSymbolicInputEditorQuestion(page, courseInstance);

  const formulaEditor = page.locator('.pl-symbolic-input:has(input[name="x-latex"]) math-field');
  await expect(formulaEditor).toBeVisible();
  await expect(
    formulaEditor,
    'deferred symbolic input test setup should finish initializing',
  ).toHaveAttribute('data-test-initialized', 'true');
  await fillFormulaEditor(formulaEditor, 'y');
  await page.getByRole('button', { name: /Save & Grade/ }).click();

  await expect(page.getByRole('heading', { name: 'Submitted answer' })).toBeVisible();
  await expect(page.locator('input[name="x"]')).toHaveValue('y');
  await expect(page.locator('input[name="x-latex"]')).toHaveValue('y');

  const originalFormData = await page
    .locator('form.question-form')
    .getAttribute('data-original-form-data');
  const initialValues = new URLSearchParams(originalFormData ?? '');
  expect(Object.fromEntries(initialValues)).toMatchObject({
    x: 'y',
    'x-latex': 'y',
  });
});

test.describe('pl-symbolic-input plus-minus', () => {
  test.beforeEach(async ({ page, courseInstance }) => {
    await openSymbolicInputEditorQuestion(page, courseInstance);
  });

  test('rejects \\pm but accepts a typed "+-"', async ({ page }) => {
    const formulaEditor = page.locator('.pl-symbolic-input:has(input[name="x-latex"]) math-field');
    await expect(formulaEditor).toBeVisible();

    await formulaEditor.press('2');
    await page.keyboard.insertText('\u00b1');
    await page.keyboard.press('y');
    await expect(page.locator('input[name="x-latex"]')).toHaveValue('2\\pm y');
    await page.getByRole('button', { name: 'Save only' }).click();
    await expect(formulaEditor).toHaveClass(/is-invalid/);
    await expect(
      page.getByRole('button', { name: 'More info…', exact: true }).first(),
    ).toHaveAttribute('data-bs-content', /Your answer refers to an invalid symbol "±"\./);

    await fillFormulaEditor(formulaEditor, '');
    for (const key of '2+-y') await formulaEditor.press(key);
    await page.getByRole('button', { name: 'Save only' }).click();
    await expect(page.locator('input[name="x-latex"]')).toHaveValue('2+-y');
    await expect(formulaEditor).not.toHaveClass(/is-invalid/);
  });
});
