import { expect, it } from 'vitest';

import { getCustomPrintInstructionsHtml, getDefaultPrintInstructions } from './print-cover.js';
import { htmlToTextBlocks } from './printable-cover.js';

it('preserves literal instructions when the prefilled Markdown is edited and rendered', () => {
  const draft = getDefaultPrintInstructions(
    '<p>Enter <code>&lt;answer&gt;</code> and keep *literal* text.</p><ul><li>Use &lt;value&gt; and &amp;copy; as written.</li></ul>',
  );
  const blocks = htmlToTextBlocks(
    getCustomPrintInstructionsHtml(`${draft}\n\nEdited instruction.`),
  );
  expect(blocks.slice(1)).toEqual([
    {
      type: 'paragraph',
      runs: [
        { text: 'Enter ' },
        { text: '<answer>', code: true },
        { text: ' and keep *literal* text.' },
      ],
    },
    {
      type: 'list',
      ordered: false,
      items: [[{ text: 'Use <value> and &copy; as written.' }]],
    },
    { type: 'paragraph', runs: [{ text: 'Edited instruction.' }] },
  ]);
});

it('keeps table rows and cells distinct in custom cover instructions', () => {
  const instructions = [
    '| Section | Questions | Notes |',
    '| --- | --- | --- |',
    '| **A** | 1–3 | Show work |',
    '| B | 4–6 | |',
  ].join('\n');

  expect(htmlToTextBlocks(getCustomPrintInstructionsHtml(instructions))).toEqual([
    { type: 'paragraph', runs: [{ text: 'Section | Questions | Notes' }] },
    {
      type: 'paragraph',
      runs: [{ text: 'A', bold: true }, { text: ' | 1–3 | Show work' }],
    },
    { type: 'paragraph', runs: [{ text: 'B | 4–6 |' }] },
  ]);
});
