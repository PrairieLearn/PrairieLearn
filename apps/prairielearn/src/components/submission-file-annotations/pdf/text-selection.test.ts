import { JSDOM } from 'jsdom';
import { afterEach, expect, test, vi } from 'vitest';

import { readPdfTextSelection } from './text-selection.js';

afterEach(() => vi.unstubAllGlobals());

test('limits a selection across a document divider to the page where the drag began', () => {
  const { window } = new JSDOM('<div>First document</div><hr>Second.pdf<div>Second document</div>');
  vi.stubGlobal('document', window.document);
  vi.stubGlobal('Range', window.Range);
  const [first, second] = window.document.querySelectorAll('div');
  const selection = window.getSelection()!;
  const page = { left: 0, top: 0, width: 200, height: 100 };
  // JSDOM provides native Range operations but doesn't lay out the selected text.
  Object.defineProperty(window.Range.prototype, 'getClientRects', {
    value: () => [{ left: 10, top: 90, width: 80, height: 30 }],
  });

  selection.setBaseAndExtent(first.firstChild!, 6, second.firstChild!, 6);
  expect(readPdfTextSelection(selection, first, page, 1)).toEqual({
    text: 'document',
    rects: [{ x: 10, y: 90, width: 80, height: 10 }],
  });
  expect(readPdfTextSelection(selection, second, page, 1)).toBeUndefined();

  selection.setBaseAndExtent(second.firstChild!, 6, first.firstChild!, 6);
  expect(readPdfTextSelection(selection, second, page, 1)?.text).toBe('Second');
  expect(readPdfTextSelection(selection, first, page, 1)).toBeUndefined();
});
