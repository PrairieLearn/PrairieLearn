import clsx from 'clsx';
import { type PDFDocumentProxy, TextLayer } from 'pdfjs-dist';
import { useEffect, useEffectEvent, useRef } from 'react';

import type { PagePoint } from './page-layout.js';
import { type PdfTextSelection, readPdfTextSelection } from './text-selection.js';

export function PdfTextLayer({
  pdf,
  pageNumber,
  scale,
  enabled,
  onTextClick,
  onSelection,
}: {
  pdf: PDFDocumentProxy;
  pageNumber: number;
  scale: number;
  enabled: boolean;
  onTextClick?: (point: PagePoint) => void;
  onSelection: (selection: PdfTextSelection) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const pointerAnchorRef = useRef<{
    pointerId: number;
    x: number;
    y: number;
    caret?: { node: Node; offset: number };
  }>(undefined);
  const selectText = useEffectEvent(onSelection);
  const clickText = useEffectEvent((point: PagePoint) => onTextClick?.(point));

  // Keep the DOM text geometry synchronized with the exact page viewport used by the canvas.
  useEffect(() => {
    const container = ref.current!;
    const controller = new AbortController();
    let layer: TextLayer | undefined;
    pointerAnchorRef.current = undefined;
    container.replaceChildren();
    container.dataset.state = 'loading';
    void (async () => {
      const page = await pdf.getPage(pageNumber);
      controller.signal.throwIfAborted();
      const viewport = page.getViewport({ scale });
      container.style.setProperty('--total-scale-factor', String(scale * page.userUnit));
      layer = new TextLayer({
        container,
        viewport,
        textContentSource: page.streamTextContent({
          includeMarkedContent: true,
        }),
      });
      await layer.render();
      controller.signal.throwIfAborted();
      container.dataset.state = layer.textDivs.length ? 'ready' : 'empty';
    })().catch(() => {
      // Image-only or unsupported text never blocks page rendering or freehand markup.
      if (!controller.signal.aborted) {
        container.replaceChildren();
        container.dataset.state = 'unavailable';
      }
    });
    return () => {
      controller.abort();
      layer?.cancel();
    };
  }, [pdf, pageNumber, scale]);

  // Pointer-up can occur outside the text layer after an otherwise normal selection drag.
  useEffect(() => {
    if (!enabled) {
      pointerAnchorRef.current = undefined;
      return;
    }
    let frame: number | undefined;
    let selectionFrame: number | undefined;
    const restoreRotatedSelection = (event: PointerEvent) => {
      const anchor = pointerAnchorRef.current;
      const layer = ref.current;
      if (
        !anchor?.caret ||
        anchor.pointerId !== event.pointerId ||
        !layer ||
        !anchor.caret.node.isConnected ||
        Math.hypot(event.clientX - anchor.x, event.clientY - anchor.y) < 3
      ) {
        return;
      }
      const focus = caretAtPoint(layer, event.clientX, event.clientY);
      if (focus) {
        window
          .getSelection()
          ?.setBaseAndExtent(anchor.caret.node, anchor.caret.offset, focus.node, focus.offset);
      }
    };
    // Chrome can move the anchor as well as the focus when text is rotated.
    // Keep its native caret geometry, but preserve the user's initial anchor.
    const move = (event: PointerEvent) => {
      if (!pointerAnchorRef.current?.caret) return;
      if (selectionFrame !== undefined) cancelAnimationFrame(selectionFrame);
      selectionFrame = requestAnimationFrame(() => restoreRotatedSelection(event));
    };
    const finish = (event: PointerEvent) => {
      const anchor = pointerAnchorRef.current;
      if (!anchor || anchor.pointerId !== event.pointerId) return;
      if (selectionFrame !== undefined) cancelAnimationFrame(selectionFrame);
      frame = requestAnimationFrame(() => {
        const layer = ref.current;
        const paper = layer?.parentElement;
        if (!layer || !paper || pointerAnchorRef.current !== anchor) return;
        restoreRotatedSelection(event);
        pointerAnchorRef.current = undefined;
        const native = window.getSelection();
        const bounds = paper.getBoundingClientRect();
        const result = readPdfTextSelection(native, layer, bounds, scale);
        if (result) {
          native?.removeAllRanges();
          selectText(result);
        } else if (Math.hypot(event.clientX - anchor.x, event.clientY - anchor.y) < 5) {
          // A click on a selectable glyph should place the same note as a click on blank paper.
          clickText({ x: (anchor.x - bounds.left) / scale, y: (anchor.y - bounds.top) / scale });
        }
      });
    };
    const cancel = () => {
      pointerAnchorRef.current = undefined;
      if (selectionFrame !== undefined) cancelAnimationFrame(selectionFrame);
    };
    document.addEventListener('pointermove', move);
    document.addEventListener('pointerup', finish);
    document.addEventListener('pointercancel', cancel);
    return () => {
      document.removeEventListener('pointermove', move);
      document.removeEventListener('pointerup', finish);
      document.removeEventListener('pointercancel', cancel);
      if (frame !== undefined) cancelAnimationFrame(frame);
      if (selectionFrame !== undefined) cancelAnimationFrame(selectionFrame);
    };
  }, [enabled, pageNumber, scale]);

  return (
    <div
      ref={ref}
      className={clsx('pdf-text-layer', 'textLayer', { enabled })}
      data-testid="pdf-text-layer"
      aria-label={`Selectable text for PDF page ${pageNumber}`}
      onPointerDown={(event) => {
        if (!enabled || event.button !== 0 || !event.isPrimary) return;
        const target = event.target;
        if (
          !(target instanceof HTMLElement) ||
          !target.matches('span:not(.markedContent):not([role="img"])')
        ) {
          return;
        }
        const rotated = Number(event.currentTarget.dataset.mainRotation ?? 0) !== 0;
        pointerAnchorRef.current = {
          pointerId: event.pointerId,
          x: event.clientX,
          y: event.clientY,
          caret:
            rotated && event.pointerType !== 'touch'
              ? caretAtPoint(event.currentTarget, event.clientX, event.clientY)
              : undefined,
        };
      }}
    />
  );
}

function caretAtPoint(
  layer: HTMLElement,
  x: number,
  y: number,
): { node: Node; offset: number } | undefined {
  const owner: Partial<Pick<Document, 'caretPositionFromPoint' | 'caretRangeFromPoint'>> =
    layer.ownerDocument;
  const position = owner.caretPositionFromPoint?.(x, y);
  if (position && layer.contains(position.offsetNode)) {
    return { node: position.offsetNode, offset: position.offset };
  }
  // oxlint-disable-next-line typescript/no-deprecated -- Older WebKit versions only expose the range API.
  const range = owner.caretRangeFromPoint?.(x, y);
  if (range && layer.contains(range.startContainer)) {
    return { node: range.startContainer, offset: range.startOffset };
  }
}
