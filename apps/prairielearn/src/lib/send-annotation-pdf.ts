import type { Response } from 'express';

/** Serve retained document bytes through the same access controls as their feedback. */
export function sendAnnotationPdf(res: Response, file: { file_name: string; pdf: Buffer }) {
  res.set({
    'Cache-Control': 'private, no-store',
    'Content-Security-Policy': "sandbox; default-src 'none'",
    'X-Content-Type-Options': 'nosniff',
  });
  res.attachment(file.file_name).type('application/pdf').send(file.pdf);
}
