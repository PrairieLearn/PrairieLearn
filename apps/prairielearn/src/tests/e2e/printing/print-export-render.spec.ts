import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { PDFDocument, PDFName, PDFRawStream } from 'pdf-lib';
import sharp from 'sharp';
import * as unzipper from 'unzipper';

import { serializePrintDocument } from '../../../lib/client/printing/print-document.js';
import { closePrintRenderer } from '../../../lib/printing/index.js';
import { renderPrintExport } from '../../../lib/printing/print-export-render.js';
import { digestPrintHtml } from '../../../lib/printing/print-snapshot-id.js';
import { withConfig } from '../../utils/config.js';
import { expect, test } from '../fixtures.js';

test.use({ baseURL: '' });

for (const format of ['pdf', 'docx'] as const) {
  test(`loads ${format} export images from the worker's local listener`, async ({ page }) => {
    const image = await sharp({
      create: { width: 120, height: 60, channels: 3, background: 'red' },
    })
      .png()
      .toBuffer();
    const assetPath =
      '/pl/course_instance/1/instructor/assessment/2/print_form/3/question/4/clientFilesQuestion/figure.png';
    const requests: string[] = [];
    const server = createServer((request, response) => {
      requests.push(request.url!);
      response.writeHead(200, { 'Content-Type': 'image/png' });
      response.end(image);
    });
    await new Promise<void>((resolve) => server.listen(0, resolve));
    try {
      const questionHtml = `<article class="printing-question" data-question-number="1"><div class="question-body"><img src="${assetPath}" data-docx-figure="1" width="120" height="60" alt="Question figure"></div></article>`;
      await page.setContent(`<!doctype html><html data-print-status="ready" data-print-question-count="1" data-print-omitted-question-count="0" data-print-form-label="A1" data-print-document="assessment"><head>
        <style>.pagedjs_page { width: 816px; height: 1056px; padding: 52px; box-sizing: border-box; } .pagedjs_area { height: 952px; }</style>
        </head><body><div class="pagedjs_page"><div class="pagedjs_area">${questionHtml}</div></div></body></html>`);
      const html = await page.locator(':root').evaluate(serializePrintDocument);
      const snapshot = {
        formLabel: 'A1',
        printDocument: 'assessment' as const,
        localPreviewUrl:
          'http://localhost:6001/pl/course_instance/1/instructor/assessment/2/print_form/3/preview?document=assessment',
        html,
        htmlDigest: digestPrintHtml(html),
        assetScope: {
          courseInstanceId: '1',
          assessmentId: '2',
          printFormId: '3',
          printFormQuestionIds: ['4'],
          authnUserId: '1',
          userId: '1',
        },
      };
      const output = await withConfig(
        { serverType: 'http', serverPort: String((server.address() as AddressInfo).port) },
        () =>
          renderPrintExport(
            format === 'pdf'
              ? {
                  format,
                  document: 'assessment',
                  filename: 'form.pdf',
                  snapshots: [snapshot],
                  covers: [],
                }
              : {
                  format,
                  document: 'assessment',
                  filename: 'form.docx',
                  snapshot,
                  source: {
                    html: questionHtml,
                    figures: [{ id: '1', width: 120, height: 60, alt: 'Question figure' }],
                  },
                  footer: { left: '', center: '', right: '' },
                },
          ),
      );
      expect(requests).toContain(assetPath);
      if (format === 'pdf') {
        const pdf = await PDFDocument.load(output);
        const images = pdf.context
          .enumerateIndirectObjects()
          .map(([, object]) => object)
          .filter(
            (object) =>
              object instanceof PDFRawStream &&
              object.dict.get(PDFName.of('Subtype')) === PDFName.of('Image'),
          );
        expect(images).toHaveLength(1);
      } else {
        const archive = await unzipper.Open.buffer(output);
        expect(archive.files.filter((file) => file.path.startsWith('word/media/'))).toHaveLength(1);
      }
    } finally {
      await closePrintRenderer();
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });
}
