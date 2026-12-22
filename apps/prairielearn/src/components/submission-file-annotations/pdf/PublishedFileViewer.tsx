import { PdfFile } from './PdfFile.js';
import type { PdfFileSource } from './load-pdf.js';

const loadPdfViewer = async () => (await import('./PdfAnnotationViewer.js')).PdfAnnotationViewer;

export function PublishedFileViewer(source: PdfFileSource) {
  return <PdfFile key={source.url} {...source} loadView={loadPdfViewer} viewProps={{}} />;
}
PublishedFileViewer.displayName = 'PublishedFileViewer';
