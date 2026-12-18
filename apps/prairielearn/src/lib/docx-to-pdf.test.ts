import { readFile } from 'node:fs/promises';

import { expect, test, vi } from 'vitest';

import { withConfig } from '../tests/utils/config.js';

import { convertDocxToPdf } from './docx-to-pdf.js';

test('stops a Word preview that grows past the PDF size limit during conversion', async () => {
  const docx = await readFile(
    new URL('../tests/testSubmissionFiles/worksheet.docx', import.meta.url),
  );
  const chunk = new Uint8Array(1024 * 1024);
  const cancel = vi.fn();
  let chunks = 0;
  const stream = new ReadableStream({
    pull(controller) {
      if (++chunks > 34) controller.close();
      else controller.enqueue(chunk);
    },
    cancel,
  });
  using fetch = vi.spyOn(globalThis, 'fetch');
  fetch.mockResolvedValue(new Response(stream, { headers: { 'Content-Type': 'application/pdf' } }));
  await withConfig({ docxConversionUrl: 'http://docx.test' }, async () => {
    await expect(convertDocxToPdf(docx)).rejects.toThrow('32 MiB');
  });
  expect(cancel).toHaveBeenCalledOnce();
});
