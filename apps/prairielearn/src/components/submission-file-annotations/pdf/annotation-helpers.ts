import type {
  Annotation,
  AnnotationKind,
  PageGeometry,
} from '../../../lib/submission-file-annotations/pdf.js';
import type { RubricEvidence } from '../../../lib/submission-file-annotations/rubric.js';

import { fitComment } from './annotation-renderer.js';
import { type BrushSettings, type EmojiStampSettings, strokeWidthFor } from './editor-tools.js';
import { type PagePoint, SIDE_MARGIN } from './page-layout.js';
import type { PdfTextSelection } from './text-selection.js';

export function createAnnotation(
  kind: AnnotationKind,
  point: PagePoint,
  brush: BrushSettings,
  id: string = crypto.randomUUID(),
): Annotation {
  return {
    id,
    kind,
    x: point.x,
    y: point.y,
    width: 1,
    height: 1,
    points: [],
    text: '',
    color: brush.color,
    strokeWidth: strokeWidthFor(kind, brush.strokeWidth),
    fontSize: kind === 'emoji' ? 34 : brush.fontSize,
    scaleX: 1,
    scaleY: 1,
    rotation: 0,
  };
}
export function createEmojiStamp(
  point: PagePoint,
  stamp: EmojiStampSettings,
  brush: BrushSettings,
  id?: string,
): Annotation {
  return {
    ...createAnnotation('emoji', point, brush, id),
    text: stamp.text,
    scaleX: stamp.scale,
    scaleY: stamp.scale,
    width: 42,
    height: 42,
  };
}
export function createTextHighlight(
  { text, rects }: PdfTextSelection,
  brush: BrushSettings,
): Annotation {
  const x = Math.min(...rects.map((r) => r.x));
  const y = Math.min(...rects.map((r) => r.y));
  // Store the selection relative to the mark so adding a comment keeps the same anchor.
  const local = rects.map((r) => ({ ...r, x: r.x - x, y: r.y - y }));
  return {
    ...createAnnotation('text-highlight', { x, y }, brush),
    rects: local,
    selectedText: text,
    width: Math.max(...local.map((r) => r.x + r.width)),
    height: Math.max(...local.map((r) => r.y + r.height)),
  };
}
export function createComment(
  anchor: PagePoint & Pick<Annotation, 'arrowTip' | 'rects' | 'selectedText'>,
  text: string,
  brush: BrushSettings,
  page: PageGeometry,
  rubricEvidence?: RubricEvidence,
): Annotation {
  const { rects = [], arrowTip } = anchor;
  const width = Math.min(240, Math.max(80, page.width - 16));
  const x = Math.max(
    -SIDE_MARGIN - anchor.x + 8,
    Math.min(0, page.width + SIDE_MARGIN - anchor.x - width - 8),
  );
  const y = rects.length ? Math.max(...rects.map((r) => r.y + r.height)) + 8 : 0;
  return fitComment(
    {
      ...createAnnotation('comment', anchor, brush),
      width,
      text,
      rubricEvidence,
      color: '#f5ce32',
      rects,
      selectedText: anchor.selectedText,
      ...(arrowTip ? { arrowTip } : { commentOffset: { x, y } }),
    },
    page,
  );
}
