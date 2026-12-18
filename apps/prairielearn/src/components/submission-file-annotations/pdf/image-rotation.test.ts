import { expect, test } from 'vitest';

import { createDocument } from '../../../lib/submission-file-annotations/pdf.js';

import { createAnnotation } from './annotation-helpers.js';
import { DEFAULT_BRUSH } from './editor-tools.js';
import { displayedPages, imagePadding, rotateImage } from './image-rotation.js';

test('rotates margin feedback with its image and leaves source geometry intact', () => {
  const source = { width: 600, height: 400, rotation: 0 };
  const document = createDocument('source', 'work.png', [source]);
  const note = {
    ...createAnnotation('comment', { x: -200, y: 120 }, DEFAULT_BRUSH, 'margin'),
    text: 'Check this',
    width: 160,
    height: 40,
    arrowTip: { x: 240, y: 0 },
  };
  document.annotations = { 1: [note] };
  const turned = rotateImage(document);
  expect(turned.document.pages).toEqual([source]);
  expect(displayedPages(turned.document.pages, turned.imageRotation)[0]).toMatchObject({
    width: 400,
    height: 600,
  });
  expect(turned.annotations[1][0]).toMatchObject({
    x: 120,
    y: 800,
    rotation: 270,
    arrowTip: note.arrowTip,
  });
  expect(imagePadding(turned, 600).bottom).toBeGreaterThanOrEqual(200);
  expect(rotateImage(rotateImage(rotateImage(turned)))).toEqual({ ...document, imageRotation: 0 });
});
