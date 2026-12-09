import { parseHTMLElement } from '@prairielearn/browser-utils';
import { html } from '@prairielearn/html';

const GENERIC_RESPONSE_PLACEHOLDERS = new Set([
  'asymptotic expression',
  'expression',
  'integer',
  'matrix',
  'number',
  'number + unit',
  'string',
  'symbolic expression',
  'text',
  'unit',
]);

function printedResponseHint(placeholder: string): string | null {
  const hint = placeholder.trim();
  if (!hint || GENERIC_RESPONSE_PLACEHOLDERS.has(hint.toLowerCase())) return null;

  const withUnits = /\s\+\sunit$/i.test(hint);
  const fieldHint = withUnits ? hint.replace(/\s\+\sunit$/i, '') : hint;
  const generated = /^(number|matrix|real or complex)\s+(\([^)]+\)|±.+)$/i.exec(fieldHint);
  if (!generated) return hint;

  const detail = generated[2].startsWith('(') ? generated[2].slice(1, -1) : generated[2];
  const precision = /^(\d+) (?:sig figs?|significant figures?)$/i.exec(detail);
  const decimals = /^(\d+) (?:decimal places?|digits? after decimal)$/i.exec(detail);
  const instruction = precision
    ? `${precision[1]} significant figure${precision[1] === '1' ? '' : 's'}`
    : decimals
      ? `${decimals[1]} decimal place${decimals[1] === '1' ? '' : 's'}`
      : null;
  if (instruction) {
    const quantity =
      generated[1].toLowerCase() === 'matrix' ? `${instruction} per entry` : instruction;
    return withUnits ? `${quantity}; include units` : quantity;
  }
  if (detail.toLowerCase() === 'exact' || detail.startsWith('rtol=') || fieldHint.includes('±')) {
    return withUnits ? 'Include units' : null;
  }
  return hint;
}

function createResponseArea(label: string): HTMLDivElement {
  return parseHTMLElement<HTMLDivElement>(
    document,
    html`<div class="printing-response-area" data-print-response-area>
      <div class="printing-response-label">${label}</div>
      <div class="printing-response-lines" aria-hidden="true"></div>
    </div>`,
  );
}

function replaceWithResponseArea(element: HTMLElement, label: string): void {
  element.replaceWith(createResponseArea(label));
}

function decodeBase64Utf8(value: string): string {
  try {
    const bytes = Uint8Array.from(atob(value), (character) => character.charCodeAt(0));
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch (error) {
    throw new Error(
      'Starter code could not be read. Check the question’s file editor before printing.',
      {
        cause: error,
      },
    );
  }
}

function replaceFileEditors(source: HTMLElement): void {
  for (const editor of source.querySelectorAll<HTMLElement>('[id^="file-editor-"]')) {
    const header = editor.querySelector<HTMLElement>('.card-header')?.cloneNode(true);
    let fileName = '';
    if (header instanceof HTMLElement) {
      for (const button of header.querySelectorAll('button')) button.remove();
      fileName = header.textContent.trim();
    }
    const encodedContents = editor.querySelector<HTMLInputElement>('input[type="hidden"]')?.value;
    const contents = encodedContents == null ? null : decodeBase64Utf8(encodedContents);
    const paperEditor = parseHTMLElement(
      document,
      html`<div class="printing-file-editor">
        ${fileName ? html`<div class="printing-file-editor-name">${fileName}</div>` : ''}
        ${contents ? html`<div class="printing-file-editor-starter-label">Starter code</div>` : ''}
      </div>`,
    );
    if (contents) {
      const starterContents = document.createElement('pre');
      starterContents.className = 'printing-file-editor-contents';
      starterContents.textContent = contents;
      paperEditor.append(starterContents);
    }
    paperEditor.append(createResponseArea('Written response'));
    editor.replaceWith(paperEditor);
  }
}

function expandMultipleChoiceDropdowns(source: HTMLElement): void {
  for (const dropdown of source.querySelectorAll<HTMLElement>('.pl-multiple-choice-dropdown')) {
    const select = dropdown.querySelector('select');
    if (!select) continue;

    const choices = document.createElement('div');
    choices.className = 'printing-choice-list';
    for (const option of select.querySelectorAll<HTMLOptionElement>('option')) {
      if (!option.value) continue;
      const choice = document.createElement('div');
      choice.className = 'printing-choice';

      const marker = document.createElement('span');
      marker.className = 'printing-choice-marker';
      marker.ariaHidden = 'true';

      const content = document.createElement('span');
      if (option.dataset.content === undefined) {
        content.textContent = option.textContent;
      } else {
        content.innerHTML = option.dataset.content;
      }
      choice.append(marker, content);
      choices.append(choice);
    }
    dropdown.replaceWith(choices);
  }
}

function moveResponseControlPlaceholders(source: HTMLElement): void {
  const controls = source.querySelectorAll<HTMLElement>(
    'input[placeholder]:not([type="hidden"]):not([type="file"]), textarea[placeholder], math-field[placeholder], math-field[data-placeholder-text]',
  );

  for (const control of controls) {
    const placeholder = printedResponseHint(
      control.dataset.placeholderText ?? control.getAttribute('placeholder') ?? '',
    );
    control.removeAttribute('placeholder');
    control.removeAttribute('data-placeholder-text');
    if (!placeholder) continue;

    const helper = document.createElement('small');
    helper.className = 'printing-response-placeholder';
    helper.textContent = placeholder;

    if (control.tagName === 'TEXTAREA') {
      control.after(helper);
    } else {
      const field = document.createElement('span');
      field.className = 'printing-response-field';
      control.replaceWith(field);
      field.append(control, helper);
    }
  }
}

function replaceImageCapture(source: HTMLElement): void {
  for (const capture of source.querySelectorAll<HTMLElement>('.image-capture-card')) {
    const response = createResponseArea('Show your work');
    response.classList.add('printing-drawing-response');
    capture.replaceWith(response);
  }
}

function replaceTextControls(source: HTMLElement): void {
  for (const control of source.querySelectorAll<HTMLElement>(
    'input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]), math-field, select',
  )) {
    const line = document.createElement('span');
    line.className = 'printing-response-line';
    line.dataset.printResponseLine = '';
    line.dataset.printAnswerName = control.getAttribute('name') ?? control.id;
    line.setAttribute('role', 'img');
    line.setAttribute('aria-label', control.getAttribute('aria-label') ?? 'Answer');
    if (control.id) line.id = control.id;
    const size = Number(control.getAttribute('size') ?? 26);
    const width = `${Math.max(8, Math.min(size, 35))}ch`;
    line.style.setProperty('--printing-response-width', width);
    control
      .closest<HTMLElement>('.printing-response-field')
      ?.style.setProperty('--printing-response-width', width);
    control.replaceWith(line);
  }
  for (const textarea of source.querySelectorAll('textarea')) {
    const response = document.createElement('div');
    response.className = 'printing-response-area printing-textarea-response';
    response.dataset.printResponseArea = '';
    if (textarea.id) response.id = textarea.id;
    const lines = document.createElement('div');
    lines.className = 'printing-response-lines';
    lines.ariaHidden = 'true';
    response.append(lines);
    textarea.replaceWith(response);
  }
}

function expandSelectOptions(source: HTMLElement): void {
  for (const select of source.querySelectorAll('select')) {
    const matching = select.closest('.pl-matching-container');
    if (matching?.querySelector('.pl-matching-options')) continue;
    const options = document.createElement('ol');
    options.className = matching
      ? 'pl-matching-options printing-select-options'
      : 'printing-select-options';
    options.type = 'A';
    for (const option of select.options) {
      if (!option.value.trim() || option.getAttribute('aria-label') === 'Blank') continue;
      const item = document.createElement('li');
      item.textContent = option.textContent;
      options.append(item);
    }
    if (matching) matching.append(options);
    else select.after(options);
  }
}

function createOrderBlockItem(
  block: HTMLElement,
  indentation: boolean,
  ordered: boolean,
): HTMLLIElement {
  const item = document.createElement('li');
  const position = document.createElement('span');
  position.className = 'printing-order-position';
  position.dataset.printResponseLine = '';
  position.setAttribute('role', 'img');
  position.setAttribute('aria-label', ordered ? 'Order number' : 'Include block');
  position.classList.toggle('printing-order-selection', !ordered);
  if (indentation) {
    const fields = document.createElement('div');
    fields.className = 'printing-order-fields';
    for (const [label, box] of [
      [ordered ? 'Order' : 'Use', position],
      ['Indent', position.cloneNode() as HTMLElement],
    ] as const) {
      const field = document.createElement('div');
      const caption = document.createElement('span');
      caption.className = 'printing-order-field-label';
      caption.textContent = label;
      if (label === 'Indent') {
        box.classList.remove('printing-order-selection');
        box.classList.add('printing-order-indent');
        box.setAttribute('aria-label', 'Indentation level');
      }
      field.append(caption, box);
      fields.append(field);
    }
    item.append(fields);
  } else {
    item.append(position);
  }
  const content = document.createElement('div');
  content.className = 'printing-order-block-content';
  const originalContent = block.querySelector('.pl-order-block-content') ?? block;
  content.append(...[...originalContent.childNodes].map((node) => node.cloneNode(true)));
  item.append(content);
  return item;
}

function createOrderBlockOptions(
  options: HTMLElement | null,
  indentation: boolean,
  ordered: boolean,
): HTMLElement {
  const paperOptions = document.createElement('div');
  paperOptions.className = 'printing-order-source';
  const blocks = [...(options?.querySelectorAll<HTMLElement>('.pl-order-block') ?? [])];
  let previousGroup: Element | null = null;
  let list: HTMLUListElement | undefined;

  for (const block of blocks) {
    const group = block.closest('.pl-order-blocks-pairing-indicator');
    if (!list || group !== previousGroup) {
      list = document.createElement('ul');
      list.className = 'printing-order-options';
      if (group) {
        const choiceGroup = parseHTMLElement(
          document,
          html`<div
            class="printing-order-choice-group"
            role="group"
            aria-label="Choose only one block from this group"
          >
            <div class="printing-order-choice-heading">Choose only one block from this group</div>
          </div>`,
        );
        choiceGroup.append(list);
        paperOptions.append(choiceGroup);
      } else {
        paperOptions.append(list);
      }
    }
    previousGroup = group;

    list.append(createOrderBlockItem(block, indentation, ordered));
  }
  return paperOptions;
}

function replaceOrderBlocks(source: HTMLElement): void {
  const widgets = [...source.querySelectorAll<HTMLElement>('[data-ordering-required]')];
  for (const [index, widget] of widgets.entries()) {
    const options = widget.querySelector<HTMLElement>('[id^="order-blocks-options-"]');
    const supplied = widget.querySelector<HTMLElement>('[id^="order-blocks-dropzone-"]');
    const suppliedBlocks = [...(supplied?.querySelectorAll<HTMLElement>('.pl-order-block') ?? [])];
    const paper = document.createElement('div');
    paper.className = 'printing-order-blocks';
    paper.dataset.printResponseArea = '';
    if (widgets.length > 1) {
      const heading = document.createElement('h4');
      heading.className = 'printing-order-set-heading';
      heading.textContent = `Block set ${index + 1}`;
      paper.append(heading);
    }
    const instructions = document.createElement('p');
    instructions.className = 'printing-response-instructions';
    const indentation = widget.dataset.indentationRequired === 'true';
    const ordered = widget.dataset.orderingRequired === 'true';
    instructions.textContent = [
      !ordered
        ? 'Check the box beside each block you want to include. Leave unused blocks blank. The order of the selected blocks does not matter.'
        : indentation
          ? 'Write the position of each block in its Order box (1 = first, 2 = second, and so on). Leave unused blocks blank.'
          : 'Write 1 beside the first block, 2 beside the next, and so on. Leave unused blocks blank.',
      ...(suppliedBlocks.length > 0
        ? [
            ordered
              ? 'Number the provided blocks too.'
              : 'Mark any provided blocks you want to include too.',
          ]
        : []),
      ...(indentation
        ? [
            'In each used block’s Indent box, write 0 for no indentation, 1 for one level, 2 for two levels, and so on.',
          ]
        : []),
    ].join(' ');
    paper.append(instructions);
    paper.append(createOrderBlockOptions(options, indentation, ordered));
    if (suppliedBlocks.length > 0) {
      const heading = document.createElement('div');
      heading.className = 'printing-response-label';
      heading.textContent = 'Provided blocks';
      const initial = document.createElement('ul');
      initial.className = 'printing-order-options printing-order-provided';
      initial.append(
        ...suppliedBlocks.map((block) => createOrderBlockItem(block, indentation, ordered)),
      );
      paper.append(heading, initial);
    }
    widget.replaceWith(paper);
  }
}

function normalizeFigures(source: HTMLElement): void {
  for (const drawing of source.querySelectorAll<HTMLElement>('.pl-drawing-container')) {
    // Fabric's upper canvas handles interaction. Capturing it separately repeats the drawing
    // underneath it in Word, since the two layers occupy the same space.
    for (const overlay of drawing.querySelectorAll('.canvas-container > .upper-canvas')) {
      overlay.remove();
    }
    const sidebar = drawing.querySelector('.pl-drawing-sidebar');
    if (sidebar) {
      drawing.dataset.printResponseArea = '';
      sidebar.remove();
    }
  }
  for (const drawing of source.querySelectorAll<HTMLElement>('.excalidraw-root')) {
    const canvas = drawing.querySelector('canvas');
    if (!canvas) continue;
    drawing.replaceChildren(canvas);
    drawing.className = 'printing-excalidraw';
    drawing.dataset.printResponseArea = '';
    canvas.style.cssText = '';
  }
  for (const sketch of source.querySelectorAll<HTMLElement>('.sketchresponse')) {
    const svg = sketch.querySelector<SVGSVGElement>('svg.si-canvas');
    if (!svg) continue;
    // SketchInput uses pixel coordinates without a viewBox. Resizing that SVG otherwise crops
    // the axes instead of scaling the entire drawing to the paper width.
    svg.setAttribute('viewBox', `0 0 ${svg.getAttribute('width')} ${svg.getAttribute('height')}`);
    svg.classList.add('printing-sketch');
    sketch.replaceChildren(svg);
    sketch.dataset.printResponseArea = '';
  }
  for (const media of source.querySelectorAll('iframe, video, audio')) {
    const src = [media, ...media.querySelectorAll('source')]
      .map((element) => element.getAttribute('src')?.trim())
      .find(Boolean);
    const label = media.getAttribute('title') || 'Media reference';
    let reference: HTMLAnchorElement | HTMLSpanElement;
    if (src) {
      const link = document.createElement('a');
      link.href = src;
      link.textContent = `${label}: ${link.href}`;
      reference = link;
    } else {
      reference = document.createElement('span');
      reference.textContent = label;
    }
    reference.className = 'printing-media-reference';
    media.replaceWith(reference);
  }
}

function normalizeVariableOutputs(source: HTMLElement): void {
  for (const output of source.querySelectorAll('.pl-variable-output')) {
    const tabs = output.querySelector('.nav-tabs');
    const label = document.createElement('span');
    label.textContent = tabs?.querySelector('.active')?.textContent ?? 'Variables';
    tabs?.replaceWith(label);
    for (const panel of output.querySelectorAll('.tab-pane:not(.active)')) panel.remove();
  }
}

export function normalizeAnswerPresentation(source: HTMLElement): void {
  normalizeVariableOutputs(source);
  for (const control of source.querySelectorAll('button, .modal, .popover')) control.remove();
  for (const answer of source.querySelectorAll('.pl-order-blocks-correct-answer')) {
    if (answer.closest('.printing-order-answer-group')) continue;
    let distractors = answer.nextElementSibling;
    const breaks: Element[] = [];
    while (distractors?.matches('br')) {
      breaks.push(distractors);
      distractors = distractors.nextElementSibling;
    }
    if (!distractors?.matches('.pl-order-blocks-distractors')) {
      continue;
    }
    // Keep distractors with their own solution so a page break cannot associate them with
    // the next block set's correct answer.
    const group = document.createElement('div');
    group.className = 'printing-subsection printing-order-answer-group';
    answer.before(group);
    group.append(answer, distractors);
    for (const lineBreak of breaks) lineBreak.remove();
  }
}

function groupQuestionSections(source: HTMLElement): void {
  for (const response of source.querySelectorAll('.printing-response-area')) {
    let prompt = response.previousElementSibling;
    while (prompt?.matches('script, style, template')) prompt = prompt.previousElementSibling;
    if (!prompt?.matches('p')) continue;
    const section = document.createElement('div');
    section.className = 'printing-subsection';
    prompt.before(section);
    section.append(prompt, response);
  }
  for (const heading of source.querySelectorAll<HTMLElement>(
    ':scope > h1, :scope > h2, :scope > h3, :scope > h4, :scope > h5, :scope > h6',
  )) {
    const section = document.createElement('div');
    section.className = 'printing-subsection';
    heading.before(section);
    section.append(heading);
    while (
      section.nextSibling &&
      !(
        section.nextSibling instanceof HTMLElement &&
        /^(H[1-6]|HR)$/.test(section.nextSibling.tagName)
      )
    ) {
      section.append(section.nextSibling);
    }
  }
}

function moveCheckboxInstructions(questionBody: HTMLElement): void {
  const checkboxGroups = new Set<HTMLElement>();
  for (const checkbox of questionBody.querySelectorAll<HTMLInputElement>(
    'input[type="checkbox"]',
  )) {
    const group = checkbox.closest<HTMLElement>('fieldset, [role="group"]');
    if (group) checkboxGroups.add(group);
  }

  for (const group of checkboxGroups) {
    const children = [...group.children];
    const firstOption = children.find((child) => child.matches('.form-check'));
    const instructions = children.find(
      (child) =>
        !child.matches('.form-check') && child.querySelector('.form-text.text-muted') !== null,
    );
    if (!firstOption || !instructions) continue;

    instructions.classList.add('printing-checkbox-instructions');
    firstOption.before(instructions);
  }
}

function normalizeQuestionBodyResponseControls(questionBody: HTMLElement): void {
  replaceImageCapture(questionBody);
  replaceOrderBlocks(questionBody);
  normalizeFigures(questionBody);
  normalizeVariableOutputs(questionBody);
  expandMultipleChoiceDropdowns(questionBody);
  expandSelectOptions(questionBody);
  moveCheckboxInstructions(questionBody);
  for (const control of questionBody.querySelectorAll(
    'input[type="checkbox"], input[type="radio"]',
  )) {
    control.closest('fieldset, [role="group"]')?.classList.add('printing-selection-group');
    control.closest('.form-check')?.classList.add('printing-selection-option');
  }
  replaceFileEditors(questionBody);
  moveResponseControlPlaceholders(questionBody);

  for (const upload of questionBody.querySelectorAll<HTMLElement>('.pl-file-upload-container')) {
    replaceWithResponseArea(upload, 'Written response');
  }
  for (const fileInput of questionBody.querySelectorAll<HTMLInputElement>('input[type="file"]')) {
    replaceWithResponseArea(fileInput, 'Written response');
  }
  for (const editor of questionBody.querySelectorAll<HTMLElement>(
    '.pl-rich-text-editor-container',
  )) {
    const response = createResponseArea('Written response');
    const requirements = editor.querySelector(
      '.pl-rich-text-editor-counter-container .text-secondary .small',
    );
    if (requirements?.textContent.trim()) {
      const note = document.createElement('div');
      note.className = 'printing-response-instructions';
      note.textContent = requirements.textContent.trim();
      response.firstElementChild?.after(note);
    }
    editor.replaceWith(response);
  }
  for (const workspaceLink of questionBody.querySelectorAll<HTMLElement>(
    'a[href*="/workspace"], button[data-workspace-url]',
  )) {
    replaceWithResponseArea(workspaceLink, 'Written response');
  }

  for (const input of questionBody.querySelectorAll<HTMLInputElement>('input[type="hidden"]')) {
    input.remove();
  }
  replaceTextControls(questionBody);
  for (const input of questionBody.querySelectorAll<HTMLInputElement>('input')) {
    input.checked = false;
    input.removeAttribute('checked');
    input.removeAttribute('required');
    input.removeAttribute('value');
    input.disabled = true;
    input.tabIndex = -1;
  }
  for (const editable of questionBody.querySelectorAll<HTMLElement>('[contenteditable]')) {
    editable.contentEditable = 'false';
  }
  groupQuestionSections(questionBody);
}

export function normalizeResponseControls(source: HTMLElement): void {
  for (const questionBody of source.querySelectorAll<HTMLElement>(
    '.printing-question .question-block > .question-body',
  )) {
    normalizeQuestionBodyResponseControls(questionBody);
  }

  for (const form of source.querySelectorAll('form')) {
    form.removeAttribute('action');
    form.removeAttribute('method');
  }

  for (const question of source.querySelectorAll<HTMLElement>('.printing-question')) {
    const questionBody = question.querySelector<HTMLElement>('.question-block > .question-body');
    const hasResponseControl = questionBody?.querySelector(
      'input, [data-print-response-line], [data-print-response-area], .printing-choice-list',
    );
    if (!hasResponseControl) {
      const response = createResponseArea('Response');
      response.classList.add('printing-blank-response');
      (questionBody ?? question).append(response);
    }
  }
}

export function removeResponseControlsForAnswerKey(questionBody: HTMLElement): void {
  for (const response of questionBody.querySelectorAll<HTMLElement>(
    '.printing-response-field, .printing-response-placeholder, [data-print-response-area]:not(.printing-order-blocks), [data-print-response-line], input[type="checkbox"], input[type="radio"]',
  )) {
    response.remove();
  }
}
