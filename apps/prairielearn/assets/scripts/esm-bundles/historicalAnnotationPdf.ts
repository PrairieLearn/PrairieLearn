import { decodeData } from '@prairielearn/browser-utils';

import { createMarkedUpPdfLink } from '../../../src/components/submission-file-annotations/pdf/export-pdf.js';
import {
  type PdfFileSource,
  openAnnotatedPdf,
} from '../../../src/components/submission-file-annotations/pdf/load-pdf.js';

const status = document.querySelector('main')!;
const controller = new AbortController();
try {
  const source = decodeData<PdfFileSource>('annotated-pdf');
  const { loaded, initial } = await openAnnotatedPdf(source, controller.signal);
  const link = await createMarkedUpPdfLink(loaded, initial, source.name);
  link.textContent = 'Download marked-up PDF';

  // Keep the protected history URL reloadable and the blob alive until the tab closes.
  const pdf = document.createElement('object');
  pdf.type = 'application/pdf';
  pdf.data = link.href;
  pdf.setAttribute('aria-label', link.download);
  pdf.style.cssText = 'position: fixed; inset: 0; width: 100%; height: 100%';
  pdf.append(link);
  status.replaceWith(pdf);
} catch (error) {
  status.textContent = error instanceof Error ? error.message : 'Could not open the marked-up PDF.';
} finally {
  controller.abort();
}
