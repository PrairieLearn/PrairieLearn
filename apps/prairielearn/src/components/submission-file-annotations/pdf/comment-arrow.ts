import type { PageGeometry } from '../../../lib/submission-file-annotations/pdf.js';

import { type PagePoint, SIDE_MARGIN, limitPoint } from './page-layout.js';

export const COMMENT_ARROW_STYLE = {
  stroke: '#966e14',
  fill: '#966e14',
  strokeWidth: 2,
  pointerLength: 8,
  pointerWidth: 7,
  lineCap: 'round' as const,
};

export function draggedCommentTip(
  start: PagePoint,
  end: PagePoint,
  scale: number,
  page: Pick<PageGeometry, 'width' | 'height'>,
) {
  if (Math.hypot(start.x - end.x, start.y - end.y) * scale < 5) return undefined;
  const tip = limitPoint(start, page);
  return { x: tip.x - end.x, y: tip.y - end.y };
}

/** Attach the box on the far side of the release point so it leaves the marked spot visible. */
export function arrowCommentOffset(
  point: PagePoint,
  tip: PagePoint,
  width: number,
  height: number,
  page: Pick<PageGeometry, 'width' | 'height'>,
) {
  const inset = 8;
  const minX = inset - SIDE_MARGIN - point.x;
  const minY = inset - point.y;
  const maxX = Math.max(minX, page.width + SIDE_MARGIN - point.x - width - inset);
  const maxY = Math.max(minY, page.height - point.y - height - inset);
  const x = Math.max(minX, Math.min(maxX, tip.x > 0 ? -width : 0));
  const y = Math.max(minY, Math.min(maxY, tip.y > 0 ? -height : 0));
  if (tip.x < x || tip.x > x + width || tip.y < y || tip.y > y + height) return { x, y };
  // At a page edge, fitting the box can cover the arrowhead. Shift it the shortest
  // distance that exposes the target while keeping the complete box on the page.
  const alternatives = [
    { x: tip.x - width - inset, y },
    { x: tip.x + inset, y },
    { x, y: tip.y - height - inset },
    { x, y: tip.y + inset },
  ].filter((p) => p.x >= minX && p.x <= maxX && p.y >= minY && p.y <= maxY);
  return (
    alternatives.sort((a, b) => Math.hypot(a.x - x, a.y - y) - Math.hypot(b.x - x, b.y - y))[0] ?? {
      x,
      y,
    }
  );
}
