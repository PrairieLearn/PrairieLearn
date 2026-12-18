import { escapeRegExp } from 'es-toolkit';

import {
  type RichTextContent,
  type TextAnchor,
  textAnchor,
} from '../../../lib/submission-file-annotations/passage.js';

export function findPassage(content: RichTextContent, query: string, current?: TextAnchor) {
  // Lowercasing the source can change its length and shift annotation offsets.
  const pattern = new RegExp(escapeRegExp(query), 'iu');
  const from =
    current?.quote.length === query.length && pattern.test(current.quote) ? current.start + 1 : 0;
  const offset = content.text.slice(from).search(pattern);
  const start = offset < 0 && from > 0 ? content.text.search(pattern) : from + offset;
  return start < 0 ? null : textAnchor(content, start, start + query.length);
}

/** Select whole source rows, including their indentation and the newlines between them. */
export function selectCodeLines(first: HTMLElement, last: HTMLElement) {
  const backward = Boolean(first.compareDocumentPosition(last) & Node.DOCUMENT_POSITION_PRECEDING);
  first.ownerDocument
    .getSelection()
    ?.setBaseAndExtent(
      first,
      backward ? first.childNodes.length : 0,
      last,
      backward ? 0 : last.childNodes.length,
    );
}

/** Handles both text-node and element boundaries (e.g. a browser's select-all). */
export function selectedSourceOffsets(root: HTMLElement, range: Range) {
  if (range.collapsed || !root.contains(range.commonAncestorContainer)) return null;
  // Native drags usually start and end inside text nodes. Avoid walking a long answer
  // on every selectionchange in that common case.
  const startBase = range.startContainer.parentElement?.dataset.richStart;
  const endBase = range.endContainer.parentElement?.dataset.richStart;
  if (
    startBase !== undefined &&
    endBase !== undefined &&
    range.startContainer.nodeType === 3 &&
    range.endContainer.nodeType === 3 &&
    range.startOffset < (range.startContainer.textContent?.length ?? 0) &&
    range.endOffset > 0
  ) {
    return { start: Number(startBase) + range.startOffset, end: Number(endBase) + range.endOffset };
  }
  let start: number | undefined;
  let end = 0;
  for (const span of root.querySelectorAll<HTMLElement>('[data-rich-start]')) {
    const node = span.firstChild;
    if (node?.nodeType !== 3 || !range.intersectsNode(node)) continue;
    const from = range.startContainer === node ? range.startOffset : 0;
    const to = range.endContainer === node ? range.endOffset : (node.textContent?.length ?? 0);
    if (to <= from) continue;
    const base = Number(span.dataset.richStart);
    start ??= base + from;
    end = base + to;
  }
  return start === undefined ? null : { start, end };
}

export function readSelectedPassage(root: HTMLElement, content: RichTextContent, range: Range) {
  const offsets = selectedSourceOffsets(root, range);
  return offsets && textAnchor(content, offsets.start, offsets.end);
}

// Answer splits the first and last active marks exactly at the selection boundaries.
export function activePassageRange(root: HTMLElement) {
  const marks = root.querySelectorAll('[data-rich-active]');
  if (!marks.length) return null;
  const range = root.ownerDocument.createRange();
  const last = marks[marks.length - 1];
  range.setStart(marks[0].firstChild!, 0);
  range.setEnd(last.firstChild!, last.textContent.length);
  return range;
}

export function showSelectedPassage(root: HTMLElement, backward = false) {
  const range = activePassageRange(root);
  const selection = root.ownerDocument.getSelection();
  if (!range || !selection) return;
  const { startContainer, endContainer, endOffset } = range;
  if (backward) selection.setBaseAndExtent(endContainer, endOffset, startContainer, 0);
  else selection.setBaseAndExtent(startContainer, 0, endContainer, endOffset);
}
