import { pipeline } from 'node:stream/promises';

import type { Response } from 'express';

import { getFromS3 } from './aws.js';
import { getFileStoreS3Bucket } from './file-store.js';

/** Serve retained document bytes through the same access controls as their feedback. */
export async function sendAnnotationPdf(
  res: Response,
  file: { file_name: string; pdf_key: string },
) {
  const pdf = await getFromS3(getFileStoreS3Bucket(), file.pdf_key, false);
  res.set({
    'Cache-Control': 'private, no-store',
    'Content-Security-Policy': "sandbox; default-src 'none'",
    'X-Content-Type-Options': 'nosniff',
  });
  res.attachment(file.file_name).type('application/pdf');
  await pipeline(pdf, res);
}
