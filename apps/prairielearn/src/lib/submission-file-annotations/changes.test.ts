import { expect, test } from 'vitest';

import { createAnnotation } from '../../components/submission-file-annotations/pdf/annotation-helpers.js';
import { DEFAULT_BRUSH } from '../../components/submission-file-annotations/pdf/editor-tools.js';

import { applyAnnotationChanges, diffAnnotations } from './changes.js';
import { createDocument } from './pdf.js';

test('undo restores deleted marks in drawing order without resending shifted marks', () => {
  const page = { width: 600, height: 800, rotation: 0 };
  const original = createDocument('fingerprint', 'exam.pdf', [page, page]);
  const mark = (id: string) => createAnnotation('rectangle', { x: 3, y: 5 }, DEFAULT_BRUSH, id);
  original.annotations = { 1: [mark('a'), mark('b'), mark('c'), mark('d')], 2: [mark('e')] };
  const edited = { ...original, annotations: { 1: [mark('b'), mark('d')], 2: [mark('e')] } };
  const deletion = diffAnnotations(original, edited);
  expect(deletion).toEqual({ remove: ['a', 'c'], upsert: [] });
  expect(applyAnnotationChanges(original, deletion)).toEqual(edited);

  const undo = diffAnnotations(edited, original);
  expect(undo.upsert.map(({ annotation }) => annotation.id)).toEqual(['a', 'c']);
  expect(applyAnnotationChanges(edited, undo)).toEqual(original);
});
