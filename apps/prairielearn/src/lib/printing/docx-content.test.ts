import { load } from 'cheerio';
import { Document, Packer } from 'docx';
import JSZip from 'jszip';
import { expect, it } from 'vitest';

import { buildDocxContent } from './docx-content.js';

it('keeps centered and right-aligned authored text in Word', async () => {
  const html = `<article class="printing-question" data-question-number="1"><div class="question-body">
    <h2 data-docx-align="center">Centered heading</h2>
    <p data-docx-align="right">Right-aligned note</p>
  </div></article>`;
  const content = buildDocxContent(html, [], 700);
  const zip = await JSZip.loadAsync(
    await Packer.toBuffer(new Document({ sections: [{ children: content.children }] })),
  );
  const word = load(await zip.file('word/document.xml')!.async('string'), { xml: true });
  const paragraphs = word('w\\:p').toArray();
  const heading = paragraphs.find(
    (node) => word(node).find('w\\:t').text() === 'Centered heading',
  )!;
  const note = paragraphs.find((node) => word(node).find('w\\:t').text() === 'Right-aligned note')!;
  expect(word(heading).find('w\\:jc').attr('w:val')).toBe('center');
  expect(word(note).find('w\\:jc').attr('w:val')).toBe('right');
});

it('preserves mathematical symbols and XML punctuation in native Office Math', async () => {
  const mathml =
    '<math><mi>x</mi><mo>&lt;</mo><mn>2</mn><mo>&#x2227;</mo><mi>y</mi><mo>&gt;</mo><mn>0</mn><mo>&amp;</mo><mi>α</mi></math>';
  const $ = load(
    '<article class="printing-question" data-question-number="1"><div class="question-body"><span></span></div></article>',
  );
  $('span').attr('data-docx-math', mathml);
  const content = buildDocxContent($.html(), [], 700);
  const zip = await JSZip.loadAsync(
    await Packer.toBuffer(new Document({ sections: [{ children: content.children }] })),
  );
  const xml = await zip.file('word/document.xml')!.async('string');
  const word = load(xml, { xml: true });
  expect(word('m\\:t').text()).toBe('x<2∧y>0&α');
  expect(word('m\\:oMath')).toHaveLength(1);
  expect(xml).not.toContain('&#x');
});

it('preserves math in question headings in Word', async () => {
  const $ = load(`<article class="printing-question" data-question-number="1">
    <div class="question-block"><div class="card-header"><h1>
      Question 1 (10 points): Solve <span></span>
    </h1></div></div>
    <div class="question-body"><p>Question body</p></div>
  </article>`);
  $('span').attr('data-docx-math', '<math><mi>x</mi><mo>=</mo><mn>2</mn></math>');
  const content = buildDocxContent($.html(), [], 700);
  const zip = await JSZip.loadAsync(
    await Packer.toBuffer(new Document({ sections: [{ children: content.children }] })),
  );
  const word = load(await zip.file('word/document.xml')!.async('string'), { xml: true });
  const heading = word('w\\:p').first();
  expect(heading.find('w\\:t, m\\:t').text()).toBe('Question 1 (10 points): Solve x=2');
  expect(heading.find('m\\:oMath')).toHaveLength(1);
});

it('preserves response areas and matrix tables nested inside input groups', async () => {
  const html = `<article class="printing-question" data-question-number="1"><div class="question-body">
    <div class="input-group"><div class="printing-response-area"><div class="printing-response-instructions">At most 250 words</div><div class="printing-response-lines" data-docx-height="128"></div></div></div>
    <div class="input-group"><table><tr><td>top left</td><td>top right</td></tr><tr><td>bottom left</td><td>bottom right</td></tr></table></div>
  </div></article>`;
  const content = buildDocxContent(html, [], 700);
  const zip = await JSZip.loadAsync(
    await Packer.toBuffer(new Document({ sections: [{ children: content.children }] })),
  );
  const xml = await zip.file('word/document.xml')!.async('string');
  const word = load(xml, { xml: true });
  expect(word('w\\:tbl')).toHaveLength(2);
  expect(word('w\\:tbl').last().find('w\\:tr')).toHaveLength(2);
  expect(word('w\\:tbl').first().find('w\\:tr')).toHaveLength(4);
  expect(word('w\\:t').text()).toContain('At most 250 words');
});

it('preserves blank writing space without adding rules or a border in Word', async () => {
  const html = `<article class="printing-question" data-question-number="1"><div class="question-body">
    <p>Draw a graph of the function.</p>
    <div class="printing-response-area printing-blank-response"><div class="printing-response-label">Response</div><div class="printing-response-lines" data-docx-height="206"></div></div>
  </div></article>`;
  const content = buildDocxContent(html, [], 700);
  const zip = await JSZip.loadAsync(
    await Packer.toBuffer(new Document({ sections: [{ children: content.children }] })),
  );
  const word = load(await zip.file('word/document.xml')!.async('string'), { xml: true });
  const response = word('w\\:tbl').first();
  expect(response.find('w\\:tr')).toHaveLength(1);
  expect(response.find('w\\:trHeight').attr('w:val')).toBe('3090');
  expect(response.find('w\\:tcBorders > [w\\:val="single"]')).toHaveLength(0);
  expect(response.find('w\\:tblBorders > [w\\:val="single"]')).toHaveLength(0);
});

it('skips empty table rows and preserves text when a matrix has no usable cells', async () => {
  const html = `<article class="printing-question" data-question-number="1"><div class="question-body">
    <table><tr></tr><tr><td>Usable cell</td></tr></table>
    <div class="pl-matrix-component-input-container"><table><tr><td rowspan="2">Matrix label</td></tr></table></div>
  </div></article>`;
  const content = buildDocxContent(html, [], 700);
  const zip = await JSZip.loadAsync(
    await Packer.toBuffer(new Document({ sections: [{ children: content.children }] })),
  );
  const word = load(await zip.file('word/document.xml')!.async('string'), { xml: true });
  expect(word('w\\:tbl')).toHaveLength(1);
  expect(word('w\\:tbl w\\:tr')).toHaveLength(1);
  expect(word('w\\:t').text()).toContain('Usable cell');
  expect(word('w\\:t').text()).toContain('Matrix label');
});

it.each([
  ['an oversized column span', '<td colspan="1000000000">First</td><td>Second</td>'],
  ['a malformed column span', '<td colspan="invalid">First</td><td>Second</td>'],
  ['a zero column span', '<td colspan="0">First</td><td>Second</td>'],
  ['a fractional column span', '<td colspan="1.5">First</td><td>Second</td>'],
  ['an oversized row span', '<td rowspan="1000000000">First</td><td>Second</td>'],
  ['too many total columns', '<td colspan="40">First</td><td colspan="30">Second</td>'],
])('preserves table text without allocating a table for %s', async (_, cells) => {
  const html = `<article class="printing-question" data-question-number="1"><div class="question-body">
    <table><tr>${cells}</tr></table>
  </div></article>`;
  const content = buildDocxContent(html, [], 700);
  const zip = await JSZip.loadAsync(
    await Packer.toBuffer(new Document({ sections: [{ children: content.children }] })),
  );
  const word = load(await zip.file('word/document.xml')!.async('string'), { xml: true });
  expect(word('w\\:tbl')).toHaveLength(0);
  expect(word('w\\:t').text()).toContain('First');
  expect(word('w\\:t').text()).toContain('Second');
});

it('keeps valid column spans as a Word table', async () => {
  const html = `<article class="printing-question" data-question-number="1"><div class="question-body">
    <table><tr><td colspan="2">First</td><td>Second</td></tr></table>
  </div></article>`;
  const content = buildDocxContent(html, [], 700);
  const zip = await JSZip.loadAsync(
    await Packer.toBuffer(new Document({ sections: [{ children: content.children }] })),
  );
  const word = load(await zip.file('word/document.xml')!.async('string'), { xml: true });
  expect(word('w\\:tbl')).toHaveLength(1);
  expect(word('w\\:gridCol')).toHaveLength(3);
  expect(word('w\\:gridSpan').attr('w:val')).toBe('2');
});

it('keeps writing space inside a numbered list item', async () => {
  const html = `<article class="printing-question" data-question-number="1"><div class="question-body">
    <ol><li>Explain your answer:
      <div><div class="printing-response-area"><div class="printing-response-label">Response</div><div class="printing-response-lines" data-docx-height="128"></div></div></div>
      Additional explanation.</li></ol>
  </div></article>`;
  const content = buildDocxContent(html, [], 700);
  const zip = await JSZip.loadAsync(
    await Packer.toBuffer(
      new Document({
        numbering: { config: content.numbering },
        sections: [{ children: content.children }],
      }),
    ),
  );
  const word = load(await zip.file('word/document.xml')!.async('string'), { xml: true });
  expect(word('w\\:numPr')).toHaveLength(1);
  expect(word('w\\:tbl').first().find('w\\:tr')).toHaveLength(4);
  expect(word('w\\:t').text()).toContain('Explain your answer:');
  expect(word('w\\:t').text()).toContain('Additional explanation.');
});

it('places Word response guidance below the answer line at the same left edge', async () => {
  const html = `<article class="printing-question" data-question-number="1"><div class="question-body">
    <span class="input-group"><span data-docx-width="50">Area =</span><span class="printing-response-field" data-docx-width="250"><span data-print-response-line data-docx-width="250"></span><small class="printing-response-placeholder">3 significant figures</small></span><span data-docx-width="25">m²</span></span>
  </div></article>`;
  const content = buildDocxContent(html, [], 700);
  const zip = await JSZip.loadAsync(
    await Packer.toBuffer(new Document({ sections: [{ children: content.children }] })),
  );
  const word = load(await zip.file('word/document.xml')!.async('string'), { xml: true });
  const cells = word('w\\:tbl').first().find('w\\:tr').first().find('w\\:tc');
  expect(cells).toHaveLength(3);
  expect(cells.eq(0).find('w\\:t').text()).toBe('Area =');
  expect(
    cells
      .eq(1)
      .find('w\\:p')
      .map((_, paragraph) => word(paragraph).find('w\\:t').text())
      .get(),
  ).toEqual(['____________________________', '3 significant figures']);
  expect(cells.eq(2).find('w\\:t').text()).toBe('m²');
});

it('preserves plain-text labels and units around a guided response field', async () => {
  const html = `<article class="printing-question" data-question-number="1"><div class="question-body">
    <span class="input-group">Area = <span class="printing-response-field" data-docx-width="250"><span data-print-response-line data-docx-width="250"></span><small class="printing-response-placeholder">3 significant figures</small></span> m²</span>
  </div></article>`;
  const content = buildDocxContent(html, [], 700);
  const zip = await JSZip.loadAsync(
    await Packer.toBuffer(new Document({ sections: [{ children: content.children }] })),
  );
  const word = load(await zip.file('word/document.xml')!.async('string'), { xml: true });
  const cells = word('w\\:tbl').first().find('w\\:tr').first().find('w\\:tc');
  expect(cells).toHaveLength(3);
  expect(cells.eq(0).find('w\\:t').text()).toBe('Area = ');
  expect(cells.eq(1).find('w\\:t').text()).toContain('3 significant figures');
  expect(cells.eq(2).find('w\\:t').text()).toBe(' m²');
});

it('keeps selection options separate and preserves lettered answer references', async () => {
  const html = `<article class="printing-question" data-question-number="1"><div class="question-body">
    <span class="printing-selection-group" data-docx-block="true">
      <div class="printing-selection-option"><input type="checkbox"><label><div class="pl-checkbox-key-label">(a)</div><div class="pl-checkbox-answer">First choice</div></label></div>
      <div class="printing-selection-option"><input type="radio"><label><div class="pl-multiple-choice-key-label">(b)</div><div class="pl-multiple-choice-answer">Second choice</div></label></div>
    </span>
    <ol type="A"><li>Mercury</li><li>Venus</li></ol>
  </div></article>`;
  const content = buildDocxContent(html, [], 700);
  const zip = await JSZip.loadAsync(
    await Packer.toBuffer(
      new Document({
        numbering: { config: content.numbering },
        sections: [{ children: content.children }],
      }),
    ),
  );
  const word = load(await zip.file('word/document.xml')!.async('string'), { xml: true });
  expect(word('w\\:tbl')).toHaveLength(2);
  expect(word('w\\:tbl').first().find('w\\:t').text()).toBe('☐(a)First choice');
  expect(word('w\\:tbl').last().find('w\\:t').text()).toBe('○(b)Second choice');
  expect(word('w\\:cantSplit')).toHaveLength(2);
  const numbering = load(await zip.file('word/numbering.xml')!.async('string'), { xml: true });
  expect(numbering('w\\:numFmt[w\\:val="upperLetter"]')).toHaveLength(1);
});

it('separates answer key labels from inline prompts and keeps labels with their answers', async () => {
  const html = `<article class="printing-question" data-question-number="1"><div class="question-body">
    Score = <span><small>number ±1%</small><div class="printing-answer-key" data-docx-block="true">
      <div class="printing-answer-key-label">Correct answer</div>
      <div data-docx-block="true">Score = <samp>100</samp>%</div>
    </div></span>
  </div></article>`;
  const content = buildDocxContent(html, [], 700);
  const zip = await JSZip.loadAsync(
    await Packer.toBuffer(new Document({ sections: [{ children: content.children }] })),
  );
  const word = load(await zip.file('word/document.xml')!.async('string'), { xml: true });
  const paragraphs = word('w\\:p').toArray();
  const label = paragraphs.find((node) => word(node).find('w\\:t').text() === 'Correct answer')!;
  expect(word(label).find('w\\:keepNext')).toHaveLength(1);
  expect(word(label).next().find('w\\:t').text()).toBe('Score = 100%');
  expect(paragraphs.map((node) => word(node).find('w\\:t').text())).toContain('number ±1%');
});

it('keeps dropdown option banks as separate lettered paragraphs inside inline wrappers', async () => {
  const html = `<article class="printing-question" data-question-number="1"><div class="question-body">
    <span class="d-inline-block">
      <span data-print-response-line></span>
      <ol class="printing-select-options" type="A"><li>Positive association</li><li>Negative association</li></ol>
    </span>
  </div></article>`;
  const content = buildDocxContent(html, [], 700);
  const zip = await JSZip.loadAsync(
    await Packer.toBuffer(
      new Document({
        numbering: { config: content.numbering },
        sections: [{ children: content.children }],
      }),
    ),
  );
  const word = load(await zip.file('word/document.xml')!.async('string'), { xml: true });
  const options = word('w\\:p')
    .toArray()
    .filter((node) => word(node).find('w\\:numPr').length > 0);
  expect(options.map((node) => word(node).find('w\\:t').text())).toEqual([
    'Positive association',
    'Negative association',
  ]);
  const numbering = load(await zip.file('word/numbering.xml')!.async('string'), { xml: true });
  expect(numbering('w\\:numFmt[w\\:val="upperLetter"]')).toHaveLength(1);
});

it('preserves ordering solution indentation without adding list bullets', async () => {
  const html = `<article class="printing-question" data-question-number="1"><div class="question-body">
    <ul><li class="pl-order-block" data-docx-indent="0" data-docx-mono="true">def sum(a, b):</li>
      <li class="pl-order-block" data-docx-indent="28" data-docx-mono="true">return a + b</li></ul>
  </div></article>`;
  const content = buildDocxContent(html, [], 700);
  const zip = await JSZip.loadAsync(
    await Packer.toBuffer(new Document({ sections: [{ children: content.children }] })),
  );
  const word = load(await zip.file('word/document.xml')!.async('string'), { xml: true });
  const paragraphs = word('w\\:p').toArray();
  const definition = paragraphs.find(
    (node) => word(node).find('w\\:t').text() === 'def sum(a, b):',
  )!;
  const body = paragraphs.find((node) => word(node).find('w\\:t').text() === 'return a + b')!;
  expect(word(definition).find('w\\:ind').attr('w:left')).toBe('100');
  expect(word(body).find('w\\:ind').attr('w:left')).toBe('520');
  expect(word(body).find('w\\:rFonts').attr('w:ascii')).toBe('Courier New');
  expect(word('w\\:numPr')).toHaveLength(0);
});

it('adds three lines of space only between Word questions', async () => {
  const html = `<article class="printing-question" data-question-number="1"><div class="question-body"><p>First answer</p></div></article>
    <article class="printing-question" data-question-number="2"><div class="question-body"><p>Second answer</p></div></article>`;
  const content = buildDocxContent(html, [], 700);
  const zip = await JSZip.loadAsync(
    await Packer.toBuffer(new Document({ sections: [{ children: content.children }] })),
  );
  const xml = await zip.file('word/document.xml')!.async('string');
  const gap = xml.indexOf('w:after="780"');
  expect(xml.match(/w:after="780"/g)).toHaveLength(1);
  expect(gap).toBeGreaterThan(xml.indexOf('First answer'));
  expect(gap).toBeLessThan(xml.indexOf('Question 2'));
});
