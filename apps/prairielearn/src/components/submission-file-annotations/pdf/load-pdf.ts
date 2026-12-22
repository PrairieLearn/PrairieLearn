import { GlobalWorkerOptions, type PDFDocumentProxy, getDocument } from 'pdfjs-dist';

import {
  type AnnotationDocument,
  type PageGeometry,
  createDocument,
  parseDocument,
} from '../../../lib/submission-file-annotations/pdf.js';
import type { OriginalFile } from '../DownloadOriginalFile.js';

export interface PdfFileSource {
  url: string;
  name: string;
  pdfAssets: { workerSrc: string; assetsUrl: string };
  expectedSha256: string;
  savedDocument: AnnotationDocument | null;
}

export interface LoadedPdf {
  pdf: PDFDocumentProxy;
  name: string;
  pages: PageGeometry[];
}

export interface PdfPageLocation {
  fileName: string;
  page: number;
}

export type PdfSection = OriginalFile & PdfPreview;

export interface PdfPreview {
  loaded?: LoadedPdf;
  document?: AnnotationDocument;
  clearAnnotations?: () => void;
  error?: boolean;
}

export async function openAnnotatedPdf(
  { url, name, pdfAssets, expectedSha256, savedDocument }: PdfFileSource,
  signal: AbortSignal,
) {
  const response = await fetch(url, { signal });
  if (!response.ok) throw new Error(`Could not load PDF (HTTP ${response.status}).`);
  const bytes = await response.arrayBuffer();
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  const fingerprint = Array.from(new Uint8Array(hash), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
  signal.throwIfAborted();
  if (fingerprint !== expectedSha256) {
    throw new Error(
      'The submitted PDF changed while it was opening. Reload to open the current file.',
    );
  }

  const baseUrl = pdfAssets.assetsUrl;
  GlobalWorkerOptions.workerSrc = pdfAssets.workerSrc;
  const task = getDocument({
    data: bytes,
    cMapUrl: `${baseUrl}cmaps/`,
    cMapPacked: true,
    standardFontDataUrl: `${baseUrl}standard_fonts/`,
    wasmUrl: `${baseUrl}wasm/`,
    iccUrl: `${baseUrl}iccs/`,
  });
  const destroy = () => void task.destroy();
  signal.addEventListener('abort', destroy, { once: true });
  try {
    const pdf = await task.promise;
    const pages: PageGeometry[] = [];
    for (let number = 1; number <= pdf.numPages; number++) {
      signal.throwIfAborted();
      const page = await pdf.getPage(number);
      const { width, height, rotation } = page.getViewport({ scale: 1 });
      pages.push({ width, height, rotation });
    }
    const loaded: LoadedPdf = { pdf, name, pages };
    const initial = savedDocument
      ? parseDocument(savedDocument, { fingerprint, pages })
      : createDocument(fingerprint, name, pages);
    return { loaded, initial };
  } catch (error) {
    signal.removeEventListener('abort', destroy);
    if (!signal.aborted) await task.destroy();
    throw error;
  }
}
