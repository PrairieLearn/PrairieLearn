import type { PageGeometry } from '../../../lib/submission-file-annotations/pdf.js';

export interface PagePoint {
  x: number;
  y: number;
}

type PageSize = Pick<PageGeometry, 'width' | 'height'>;

// A 240 pt comment plus space for its border and drag handles on either side.
export const SIDE_MARGIN = 264;

export function pageMargins(page: PageSize, bounds: PagePoint & PageSize) {
  function extra(distance: number) {
    return distance > 0 ? Math.min(SIDE_MARGIN, Math.ceil(distance) + 8) : 0;
  }
  return {
    left: extra(-bounds.x),
    right: extra(bounds.x + bounds.width - page.width),
    top: extra(-bounds.y),
    bottom: extra(bounds.y + bounds.height - page.height),
  };
}
