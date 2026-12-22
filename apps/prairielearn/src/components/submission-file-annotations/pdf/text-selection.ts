/** Rectangles are in the page's displayed PDF.js viewport at scale 1. */
interface PdfTextRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PdfTextSelection {
  text: string;
  rects: PdfTextRect[];
}

export interface ScreenRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** Convert browser selection boxes to persistent coordinates, independent of zoom. */
function normalizeSelectionRects(
  rectangles: Iterable<ScreenRect>,
  pageBounds: ScreenRect,
  scale: number,
): PdfTextRect[] {
  if (!Number.isFinite(scale) || scale <= 0) return [];
  const right = pageBounds.left + pageBounds.width;
  const bottom = pageBounds.top + pageBounds.height;
  const boxes: PdfTextRect[] = [];
  const seen = new Set<string>();
  const rounded = (value: number) => Math.round(value * 10_000) / 10_000;
  for (const rectangle of rectangles) {
    if (boxes.length >= 1_000) break;
    if (
      ![rectangle.left, rectangle.top, rectangle.width, rectangle.height].every(Number.isFinite)
    ) {
      continue;
    }
    const left = Math.max(pageBounds.left, rectangle.left);
    const top = Math.max(pageBounds.top, rectangle.top);
    const width = Math.min(right, rectangle.left + rectangle.width) - left;
    const height = Math.min(bottom, rectangle.top + rectangle.height) - top;
    if (width < 0.2 || height < 0.2) continue;
    const box = {
      x: rounded((left - pageBounds.left) / scale),
      y: rounded((top - pageBounds.top) / scale),
      width: rounded(width / scale),
      height: rounded(height / scale),
    };
    // A fully selected span may produce both an element box and an identical text box.
    const key = [box.x, box.y, box.width, box.height].map((value) => value.toFixed(2)).join(':');
    if (seen.has(key)) continue;
    seen.add(key);
    boxes.push(box);
  }
  return boxes;
}

/** Restrict a native selection to this page, including a drag that ends beyond it. */
export function readPdfTextSelection(
  selection: Selection | null,
  layer: HTMLElement,
  pageBounds: ScreenRect,
  scale: number,
): PdfTextSelection | undefined {
  if (!selection || selection.isCollapsed || selection.rangeCount !== 1) return;
  if (!selection.anchorNode || !layer.contains(selection.anchorNode)) return;
  const range = selection.getRangeAt(0).cloneRange();
  const contents = document.createRange();
  contents.selectNodeContents(layer);
  if (range.compareBoundaryPoints(Range.START_TO_START, contents) < 0) {
    range.setStart(contents.startContainer, contents.startOffset);
  }
  if (range.compareBoundaryPoints(Range.END_TO_END, contents) > 0) {
    range.setEnd(contents.endContainer, contents.endOffset);
  }
  const fragment = range.cloneContents();
  fragment.querySelectorAll('br').forEach((br) => br.replaceWith(document.createTextNode('\n')));
  const text = fragment.textContent.trim().slice(0, 4_000);
  if (!text) return;
  const rects = normalizeSelectionRects(range.getClientRects(), pageBounds, scale);
  return rects.length ? { text, rects } : undefined;
}
