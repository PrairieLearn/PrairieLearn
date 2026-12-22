import Konva from 'konva';
import {
  PDFDocument,
  type PDFPage,
  clip,
  concatTransformationMatrix,
  degrees,
  drawObject,
  endPath,
  popGraphicsState,
  pushGraphicsState,
  rectangle,
} from 'pdf-lib';
import type { PageViewport } from 'pdfjs-dist';

import type { AnnotationDocument } from '../../../lib/submission-file-annotations/pdf.js';

import { renderAnnotationLayer } from './annotation-renderer.js';
import type { LoadedPdf } from './load-pdf.js';
import type { pageMargins } from './page-layout.js';

type Matrix = [number, number, number, number, number, number];
const NO_MARGINS = { left: 0, right: 0, top: 0, bottom: 0 };

/**
 * A PNG's unit square is bottom-up in PDF space, while annotation coordinates
 * are top-down in the unzoomed PDF.js viewport. Compose that flip with the
 * inverse viewport transform rather than assuming a zero-origin letter page.
 * This also removes /UserUnit scaling and reverses page rotation and cropping.
 */
function overlayImageMatrix(
  transform: number[],
  width: number,
  height: number,
  { left, right, top, bottom } = NO_MARGINS,
): Matrix {
  const [a, b, c, d] = transform;
  const determinant = a * d - b * c;
  if (!Number.isFinite(determinant) || Math.abs(determinant) < 1e-12) {
    throw new Error('This PDF has an invalid page coordinate transform.');
  }
  return new Konva.Transform(transform)
    .invert()
    .translate(-left, height + bottom)
    .scale(width + left + right, -(height + top + bottom))
    .getMatrix() as Matrix;
}

export function prepareMarkupPage(
  page: PDFPage,
  {
    transform,
    width,
    height,
    viewBox,
    rotation,
  }: Pick<PageViewport, 'transform' | 'width' | 'height' | 'viewBox' | 'rotation'>,
  margins: ReturnType<typeof pageMargins> = NO_MARGINS,
): Matrix {
  if (rotation !== page.getRotation().angle) page.setRotation(degrees(rotation));
  const matrix = overlayImageMatrix(transform, width, height, margins);
  if (!margins.left && !margins.right && !margins.top && !margins.bottom) return matrix;

  // Enlarging the crop box alone would reveal previously cropped content.
  // Clip just the original streams, leaving the added markup free to span the margins.
  const [left, bottom, right, top] = viewBox;
  const { context } = page.doc;
  const clipping = context.contentStream([
    pushGraphicsState(),
    rectangle(left, bottom, right - left, top - bottom),
    clip(),
    endPath(),
  ]);
  page.node.normalize();
  page.node.wrapContentStreams(
    context.register(clipping),
    context.getPopGraphicsStateContentStream(),
  );

  // PDF page rotations are quarter turns, so opposite corners give the full bounds.
  const [a, b, c, d, x, y] = matrix;
  const bounds = [
    Math.min(x, x + a + c),
    Math.min(y, y + b + d),
    Math.abs(a + c),
    Math.abs(b + d),
  ] as const;
  page.setMediaBox(...bounds);
  page.setCropBox(...bounds);
  return matrix;
}

async function canvasBytes(canvas: HTMLCanvasElement): Promise<Uint8Array> {
  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (value) =>
        value ? resolve(value) : reject(new Error('Could not render the annotation layer.')),
      'image/png',
    );
  });
  return new Uint8Array(await blob.arrayBuffer());
}

/** Keep the original PDF's vectors and text. Only the added markup is rasterized. */
export async function createMarkedUpPdfLink(
  { pdf, name }: LoadedPdf,
  annotations: AnnotationDocument,
  title?: string,
) {
  await document.fonts.ready;
  const output = await PDFDocument.load(await pdf.getData());
  if (
    output.getPageCount() !== pdf.numPages ||
    annotations.document.pages.length !== pdf.numPages
  ) {
    throw new Error('The annotation document does not match the PDF page count.');
  }
  const pages = output.getPages();
  const imageRotation = annotations.imageRotation ?? 0;
  for (let index = 0; index < pages.length; index++) {
    const pageAnnotations = annotations.annotations[String(index + 1)] ?? [];
    if (!pageAnnotations.length && !imageRotation) continue;
    const destinationPage = pages[index];
    const sourcePage = await pdf.getPage(index + 1);
    const viewport = sourcePage.getViewport({
      scale: 1,
      rotation: (sourcePage.rotate + imageRotation) % 360,
    });
    if (!pageAnnotations.length) {
      prepareMarkupPage(destinationPage, viewport);
      continue;
    }
    const { canvas, ...margins } = await renderAnnotationLayer(
      pageAnnotations,
      viewport.width,
      viewport.height,
      2,
    );
    try {
      const png = await output.embedPng(await canvasBytes(canvas));
      const imageName = destinationPage.node.newXObject('Markup', png.ref);
      const matrix = prepareMarkupPage(destinationPage, viewport, margins);
      destinationPage.pushOperators(
        pushGraphicsState(),
        concatTransformationMatrix(...matrix),
        drawObject(imageName),
        popGraphicsState(),
      );
    } finally {
      canvas.width = 0;
      canvas.height = 0;
    }
  }
  // Native viewers otherwise show a random blob ID for untitled documents.
  if (title) output.setTitle(title);
  const link = document.createElement('a');
  link.href = URL.createObjectURL(
    new Blob([new Uint8Array(await output.save())], { type: 'application/pdf' }),
  );
  link.download = name.replace(/\.pdf$/i, '') + '-annotated.pdf';
  return link;
}

export async function downloadMarkedUpPdf(pdf: LoadedPdf, annotations: AnnotationDocument) {
  const link = await createMarkedUpPdfLink(pdf, annotations);
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 30_000);
}
