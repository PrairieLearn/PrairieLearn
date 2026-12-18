import { createHash } from 'node:crypto';

import { PDFDocument, PDFName, PDFNumber } from 'pdf-lib';

import { DocxConversionError, convertDocxToPdf } from '../docx-to-pdf.js';
import { ImageConversionError, convertImageToPdf } from '../image-to-pdf.js';
import { prepareCode } from '../prepare-code.js';
import { prepareRichText } from '../prepare-rich-text.js';
import {
  MAX_PDF_PREVIEW_INPUT_BYTES,
  type SubmissionAnnotationKind,
  type SubmissionFileAnnotationVersion,
  annotationPdfFileName,
  getSubmissionAnnotationKind,
  getSubmissionFilesByName,
  submissionCodeLanguage,
  usesAnnotationPdfPreview,
  usesPassageAnnotations,
} from '../submission-files.js';

import { SubmissionFileAnnotationError } from './error.js';
import { MAX_RICH_TEXT_SIZE } from './passage.js';
import { createDocument } from './pdf.js';

function sha256(bytes: Uint8Array) {
  return createHash('sha256').update(bytes).digest('hex');
}

function decodeFile(contents: string) {
  const bytes = Buffer.from(contents, 'base64');
  return { bytes, sourceSha256: sha256(bytes) };
}

export function matchAnnotationSources(
  submittedAnswer: unknown,
  drafts: SubmissionFileAnnotationVersion[],
) {
  const files = getSubmissionFilesByName(submittedAnswer);
  // A replaced file can leave multiple drafts with the same name. Decode its current bytes once.
  const decoded = new Map<string, ReturnType<typeof decodeFile>>();
  return drafts.flatMap((version) => {
    const file = files.get(version.fileName);
    if (!file || getSubmissionAnnotationKind(file) !== version.kind) return [];
    const source = decoded.get(file.name) ?? decodeFile(file.contents);
    decoded.set(file.name, source);
    return source.sourceSha256 === version.sourceSha256 ? [{ bytes: source.bytes, version }] : [];
  });
}

export function decodeAnnotationSource(files: unknown, fileName: string) {
  const file = getSubmissionFilesByName({ _files: files }).get(fileName);
  if (!file) {
    throw new SubmissionFileAnnotationError(
      'NOT_FOUND',
      'Submission file not found or filename is ambiguous.',
    );
  }
  const kind = getSubmissionAnnotationKind(file);
  if (!kind) {
    throw new SubmissionFileAnnotationError(
      'BAD_REQUEST',
      'This type of file does not support annotations.',
    );
  }
  // Check preview input limits before allocating the decoded buffers.
  const size = Buffer.byteLength(file.contents, 'base64');
  if (usesAnnotationPdfPreview(kind) && size > MAX_PDF_PREVIEW_INPUT_BYTES) {
    throw new SubmissionFileAnnotationError(
      'BAD_REQUEST',
      `${kind === 'docx' ? 'Word' : 'Image'} previews support uploads up to 20 MiB.`,
    );
  }
  if (usesPassageAnnotations(kind) && size > MAX_RICH_TEXT_SIZE) {
    throw new SubmissionFileAnnotationError(
      'BAD_REQUEST',
      'Text submissions must be at most 2 MiB to annotate.',
    );
  }
  return { kind, ...decodeFile(file.contents) };
}

/** Match PDF.js's scale-1 viewport without importing its browser runtime on the server. */
export async function describeSubmissionPdf(
  bytes: Uint8Array,
  fileName: string,
  pdfSha256 = sha256(bytes),
) {
  try {
    const pdf = await PDFDocument.load(bytes, { updateMetadata: false });

    const pages = pdf.getPages().map((page) => {
      const media = page.getMediaBox();
      const crop = page.getCropBox();
      const left = Math.max(media.x, crop.x);
      const bottom = Math.max(media.y, crop.y);
      const right = Math.min(media.x + media.width, crop.x + crop.width);
      const top = Math.min(media.y + media.height, crop.y + crop.height);
      const box =
        right > left && top > bottom ? { width: right - left, height: top - bottom } : media;
      const userUnit = page.node.lookupMaybe(PDFName.of('UserUnit'), PDFNumber)?.asNumber() ?? 1;
      const unit = userUnit > 0 ? userUnit : 1;
      const rawRotation = page.getRotation().angle;
      const rotation = rawRotation % 90 === 0 ? ((rawRotation % 360) + 360) % 360 : 0;
      const swapped = rotation === 90 || rotation === 270;
      return {
        width: (swapped ? box.height : box.width) * unit,
        height: (swapped ? box.width : box.height) * unit,
        rotation,
      };
    });
    return createDocument(pdfSha256, fileName, pages);
  } catch {
    throw new SubmissionFileAnnotationError(
      'BAD_REQUEST',
      'This PDF or its page layout is not supported.',
    );
  }
}

export async function prepareRendition(
  kind: Exclude<SubmissionAnnotationKind, 'pdf'>,
  fileName: string,
  bytes: Buffer,
) {
  if (usesPassageAnnotations(kind)) {
    try {
      const presentation =
        kind === 'code'
          ? prepareCode(bytes, submissionCodeLanguage(fileName)!)
          : prepareRichText(bytes);
      return { pdf: null, presentation };
    } catch (error) {
      throw new SubmissionFileAnnotationError(
        'BAD_REQUEST',
        error instanceof Error ? error.message : 'Invalid text submission.',
      );
    }
  }

  const convert = kind === 'docx' ? convertDocxToPdf : convertImageToPdf;
  const pdf = await convert(bytes).catch((error: unknown) => {
    if (!(error instanceof DocxConversionError || error instanceof ImageConversionError)) {
      throw error;
    }
    throw new SubmissionFileAnnotationError(
      error instanceof DocxConversionError && error.unavailable
        ? 'SERVICE_UNAVAILABLE'
        : 'BAD_REQUEST',
      error.message,
    );
  });
  const presentation = await describeSubmissionPdf(pdf, annotationPdfFileName(fileName, kind));
  return { pdf, presentation };
}
