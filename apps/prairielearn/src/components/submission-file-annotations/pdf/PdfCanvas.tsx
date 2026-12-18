import type { PDFDocumentProxy, RenderTask } from 'pdfjs-dist';
import { useEffect, useRef, useState } from 'react';

import type { Annotation } from '../../../lib/submission-file-annotations/pdf.js';

import { boundedCanvasScale, renderAnnotationLayer } from './annotation-renderer.js';

export function PdfCanvas({
  pdf,
  pageNumber,
  width,
  imageRotation = 0,
  thumbnail = false,
  annotations,
}: {
  pdf: PDFDocumentProxy;
  pageNumber: number;
  width: number | 'fit';
  imageRotation?: number;
  thumbnail?: boolean;
  annotations?: Annotation[];
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  const [error, setError] = useState('');
  // Render PDF.js output into the native canvas and cancel it when the viewport changes.
  useEffect(() => {
    const controller = new AbortController();
    let task: RenderTask | undefined;
    // A new asynchronous canvas render replaces any previous render error.
    // oxlint-disable-next-line react/set-state-in-effect, react-you-might-not-need-an-effect/no-adjust-state-on-prop-change
    setError('');
    void (async () => {
      const page = await pdf.getPage(pageNumber);
      controller.signal.throwIfAborted();
      if (!ref.current) return;
      const canvas = ref.current;
      const logical = page.getViewport({ scale: 1, rotation: (page.rotate + imageRotation) % 360 });
      const displayScale = width === 'fit' ? 4 / 3 : width / logical.width;
      const pixelRatio = thumbnail ? 1 : Math.min(window.devicePixelRatio || 1, 2);
      let overlay;
      if (annotations?.length) {
        await document.fonts.ready;
        controller.signal.throwIfAborted();
        overlay = await renderAnnotationLayer(
          annotations,
          logical.width,
          logical.height,
          displayScale * pixelRatio,
        );
      }
      try {
        controller.signal.throwIfAborted();
        const { left = 0, right = 0, top = 0, bottom = 0 } = overlay ?? {};
        const size = {
          width: logical.width + left + right,
          height: logical.height + top + bottom,
        };
        const scale = boundedCanvasScale(size, displayScale * pixelRatio);
        const offsetX = left * scale;
        const offsetY = top * scale;
        const viewport = logical.clone({ scale, offsetX, offsetY });
        canvas.width = Math.ceil(size.width * scale);
        canvas.height = Math.ceil(size.height * scale);
        if (width === 'fit') canvas.style.width = `${Math.min(1100, size.width * displayScale)}px`;
        const context = canvas.getContext('2d')!;
        // A wider canvas must not reveal source material outside the PDF's crop box.
        context.save();
        context.beginPath();
        context.rect(offsetX, offsetY, viewport.width, viewport.height);
        context.clip();
        task = page.render({ canvas, viewport });
        await task.promise;
        controller.signal.throwIfAborted();
        context.restore();
        if (overlay) context.drawImage(overlay.canvas, 0, 0);
      } finally {
        if (overlay) {
          overlay.canvas.width = 0;
          overlay.canvas.height = 0;
        }
      }
    })().catch((e: unknown) => {
      if (
        !controller.signal.aborted &&
        !(e instanceof Error && e.name === 'RenderingCancelledException')
      ) {
        setError('Page could not be rendered.');
      }
    });
    return () => {
      controller.abort();
      task?.cancel();
    };
  }, [pdf, pageNumber, width, imageRotation, thumbnail, annotations]);
  return (
    <>
      <canvas
        ref={ref}
        className="pdf-canvas d-block mw-100"
        aria-label={`PDF page ${pageNumber}`}
        style={{ width: width === 'fit' ? undefined : width, height: 'auto' }}
      />
      {error && (
        <span
          className="position-absolute text-danger small"
          style={{ inset: '0.5rem' }}
          role="alert"
        >
          {error}
        </span>
      )}
    </>
  );
}
