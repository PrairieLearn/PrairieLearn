import { fileTypeFromBuffer } from 'file-type';
import { PDFDocument } from 'pdf-lib';
import sharp from 'sharp';

import { MAX_PDF_PREVIEW_INPUT_BYTES, isAnnotationImageMimeType } from './submission-files.js';

export const MAX_INPUT_PIXELS = 50_000_000;
const MAX_PREVIEW_EDGE = 4096;

export class ImageConversionError extends Error {}

/** Use the same format checks and resolution limits for uploads and notebook outputs. */
export async function prepareAnnotationImage(bytes: Buffer) {
  if (bytes.byteLength > MAX_PDF_PREVIEW_INPUT_BYTES) {
    throw new ImageConversionError('Image previews support uploads up to 20 MiB.');
  }
  // Check the bytes before handing them to Sharp, which also has loaders for SVG and PDF.
  const type = await fileTypeFromBuffer(bytes).catch(() => undefined);
  if (!isAnnotationImageMimeType(type?.mime)) {
    throw new ImageConversionError('Image previews support JPEG, PNG, GIF, and WebP files.');
  }

  try {
    const input = sharp(bytes, { pages: 1, limitInputPixels: MAX_INPUT_PIXELS });
    const { mediaType, format, width, height } = await input.metadata();
    if (!isAnnotationImageMimeType(mediaType)) {
      throw new Error('Image format does not match its signature.');
    }
    const preview = input
      .autoOrient()
      .resize({
        width: MAX_PREVIEW_EDGE,
        height: MAX_PREVIEW_EDGE,
        fit: 'inside',
        withoutEnlargement: true,
      })
      .flatten({ background: 'white' });

    // Keep line art lossless when it fits comfortably in pdf-lib's decoded RGB buffer.
    const lossless = (format === 'png' || format === 'gif') && width * height <= 4_000_000;
    return await (
      lossless ? preview.png() : preview.jpeg({ quality: 92, chromaSubsampling: '4:4:4' })
    ).toBuffer({ resolveWithObject: true });
  } catch (cause) {
    throw new ImageConversionError(
      'Could not prepare this image. Use a readable JPEG, PNG, GIF, or WebP of up to 50 megapixels.',
      { cause },
    );
  }
}

/** Make a single, immutable page for marking up a raster submission. */
export async function convertImageToPdf(bytes: Buffer): Promise<Buffer> {
  const { data, info } = await prepareAnnotationImage(bytes);
  const pdf = await PDFDocument.create();
  const image = info.format === 'png' ? await pdf.embedPng(data) : await pdf.embedJpg(data);
  // Use an 11-inch long edge regardless of the camera resolution, so ink and type sizes are consistent.
  const size = image.scaleToFit(792, 792);
  pdf.addPage([size.width, size.height]).drawImage(image, size);
  return Buffer.from(await pdf.save());
}
