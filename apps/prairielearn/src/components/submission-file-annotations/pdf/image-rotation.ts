import {
  type AnnotationDocument,
  type PageGeometry,
  getPageAnnotations,
  withPageAnnotations,
} from '../../../lib/submission-file-annotations/pdf.js';

import { SIDE_MARGIN } from './page-layout.js';

export function displayedPages(pages: PageGeometry[], rotation = 0) {
  if (rotation !== 90 && rotation !== 270) return pages;
  const page = pages[0];
  return [{ ...page, width: page.height, height: page.width }];
}

/** The image is a single PDF page. Keep its original fingerprint and page metadata intact. */
export function rotateImage(document: AnnotationDocument): AnnotationDocument {
  const rotation = document.imageRotation ?? 0;
  const [page] = displayedPages(document.document.pages, rotation);
  // Marks store strokes, highlights and arrow tips relative to their own origin.
  const marks = getPageAnnotations(document, 1).map((mark) => ({
    ...mark,
    x: mark.y,
    y: page.width - mark.x,
    rotation: (mark.rotation + 270) % 360,
  }));
  const turns = { 0: 270, 270: 180, 180: 90, 90: 0 } as const;
  return { ...withPageAnnotations(document, 1, marks), imageRotation: turns[rotation] };
}

// A side note can move above or below the image during a quarter turn.
export function imagePadding(document: AnnotationDocument, height: number) {
  let top = 0;
  let bottom = 0;
  for (const mark of getPageAnnotations(document, 1)) {
    const radians = (mark.rotation * Math.PI) / 180;
    const dx = Math.sin(radians) * mark.scaleX;
    const dy = Math.cos(radians) * mark.scaleY;
    function include(x: number, y: number) {
      const position = mark.y + dx * x + dy * y;
      top = Math.max(top, -position);
      bottom = Math.max(bottom, position - height);
    }
    if (mark.points.length) {
      for (let i = 0; i < mark.points.length; i += 2) include(mark.points[i], mark.points[i + 1]);
    } else {
      const { x, y } = mark.commentOffset ?? { x: 0, y: 0 };
      include(x, y);
      include(x + mark.width, y);
      include(x, y + mark.height);
      include(x + mark.width, y + mark.height);
    }
  }
  const padding = (amount: number) =>
    amount > 0.01 ? Math.min(SIDE_MARGIN, Math.ceil(amount) + 8) : 0;
  return { top: padding(top), bottom: padding(bottom) };
}
