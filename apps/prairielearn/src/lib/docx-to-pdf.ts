import { fileTypeFromBuffer } from 'file-type';

import { config } from './config.js';
import { MAX_PDF_PREVIEW_INPUT_BYTES } from './submission-files.js';

const MAX_OUTPUT_BYTES = 32 * 1024 * 1024;

export class DocxConversionError extends Error {
  readonly unavailable: boolean;
  constructor(message: string, options?: ErrorOptions & { unavailable?: boolean }) {
    super(message, options);
    this.unavailable = options?.unavailable ?? false;
  }
}

/** Convert the immutable submitted bytes using the operator's private LibreOffice service. */
export async function convertDocxToPdf(bytes: Buffer): Promise<Buffer> {
  if (!config.docxConversionUrl) {
    throw new DocxConversionError('Word previews are not configured on this server.', {
      unavailable: true,
    });
  }
  if (bytes.byteLength > MAX_PDF_PREVIEW_INPUT_BYTES) {
    throw new DocxConversionError('Word previews support uploads up to 20 MiB.');
  }
  // Detect the actual document type, including when a different Office file was renamed.
  const type = await fileTypeFromBuffer(bytes).catch(() => undefined);
  if (type?.ext !== 'docx') {
    throw new DocxConversionError('This file is not a readable, unencrypted DOCX document.');
  }

  const body = new FormData();
  // Do not send the original filename or other identifying request metadata.
  body.set('files', new Blob([new Uint8Array(bytes)], { type: type.mime }), 'submission.docx');

  try {
    const res = await fetch(new URL('/forms/libreoffice/convert', config.docxConversionUrl), {
      method: 'POST',
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(50_000),
    });

    if (
      !res.ok ||
      !res.body ||
      res.headers.get('content-type')?.split(';')[0] !== 'application/pdf'
    ) {
      await res.body?.cancel();
      if ([400, 409, 422].includes(res.status)) {
        throw new DocxConversionError(
          'The Word file could not be converted. You can download the original.',
        );
      }
      throw new DocxConversionError('The Word preview service is unavailable. Try again later.', {
        unavailable: true,
      });
    }

    const chunks: Uint8Array[] = [];
    let length = 0;
    for await (const chunk of res.body) {
      length += chunk.byteLength;
      if (length > MAX_OUTPUT_BYTES) {
        throw new DocxConversionError('The converted PDF exceeds 32 MiB.');
      }
      chunks.push(chunk);
    }
    const pdf = Buffer.concat(chunks, length);
    if (!pdf.subarray(0, 5).equals(Buffer.from('%PDF-'))) {
      throw new DocxConversionError('The Word preview service returned an invalid PDF.', {
        unavailable: true,
      });
    }
    return pdf;
  } catch (error) {
    if (error instanceof DocxConversionError) throw error;
    // Do not expose the private service URL or a converter diagnostic containing student text.
    throw new DocxConversionError('The Word preview service is unavailable. Try again later.', {
      unavailable: true,
      cause: error,
    });
  }
}
