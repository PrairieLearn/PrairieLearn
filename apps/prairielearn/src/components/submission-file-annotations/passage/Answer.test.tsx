import { JSDOM } from 'jsdom';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';

import { prepareCode } from '../../../lib/prepare-code.js';
import { createRichTextDocument } from '../../../lib/submission-file-annotations/passage.js';

import { Answer } from './Answer.js';
import { readSelectedPassage } from './selection.js';

test('shows code comments and rubric items after their last line without changing the source rows', () => {
  const source = 'a = 1\nb = 2\nc = 3';
  const content = prepareCode(Buffer.from(source), 'python');
  const document = createRichTextDocument('a'.repeat(64));
  document.annotations = [
    { id: 'all', start: 0, end: 12, quote: source.slice(0, 12), comment: 'First two lines.' },
    { id: 'part', start: 4, end: 5, quote: '1', comment: 'Check this value.' },
    { id: 'highlight', start: 6, end: 11, quote: 'b = 2', comment: '' },
    {
      id: 'criterion',
      start: 12,
      end: 17,
      quote: 'c = 3',
      comment: '',
      rubricEvidence: { rubricItemId: '1', description: 'Includes the final term' },
    },
  ];
  const html = renderToStaticMarkup(
    <Answer content={content} document={document} prefix="answer" interactive />,
  );
  const root = new JSDOM(html).window.document.body;
  const lines = [...root.querySelectorAll('.annotation-code-line')];
  expect(lines.map((line) => line.textContent)).toEqual(source.split('\n'));
  expect(lines[0].nextElementSibling!.textContent).toContain('Check this value.');
  expect(lines[1].nextElementSibling!.getAttribute('aria-label')).toBe('Comment on lines 1–2');
  expect(lines[1].nextElementSibling!.textContent).toContain('First two lines.');
  expect(lines[2].nextElementSibling!.textContent).toContain('Includes the final term');
  expect(root.querySelectorAll('.annotation-code-comment')).toHaveLength(3);

  const range = root.ownerDocument.createRange();
  range.setStartBefore(lines[0]);
  range.setEndAfter(lines[2]);
  expect(readSelectedPassage(root, content, range)?.quote).toBe(source);
});
