import type { ReactNode } from 'react';

import { html } from '@prairielearn/html';
import { Hydrate } from '@prairielearn/react/server';

import { mathjaxTags, pdfAnnotationAssets } from '../../lib/assets.js';
import type { AnnotationDocument } from '../../lib/submission-file-annotations/pdf.js';
import { getSubmissionFileLabel, usesAnnotationPdfPreview } from '../../lib/submission-files.js';
import type { selectOptionalPublishedFileAnnotation } from '../../models/submission-file-annotation-revision.js';

import { PublishedFileViewer } from './pdf/PublishedFileViewer.js';
import type { PdfFileSource } from './pdf/load-pdf.js';

export function publishedPdfSource(url: string, document: AnnotationDocument): PdfFileSource {
  return {
    url,
    name: document.document.name,
    expectedSha256: document.document.fingerprint,
    savedDocument: document,
    pdfAssets: pdfAnnotationAssets(),
  };
}

export function publishedFileFeedback({
  file,
  pdfUrl,
  backLink,
  originalUrl,
}: {
  file: Extract<
    NonNullable<Awaited<ReturnType<typeof selectOptionalPublishedFileAnnotation>>>,
    { document: AnnotationDocument }
  >;
  pdfUrl: string;
  backLink: ReactNode;
  originalUrl?: string;
}) {
  const pageTitle = 'Marked-up PDF';
  const source = publishedPdfSource(pdfUrl, file.document);
  return {
    pageTitle,
    headContent: html`${mathjaxTags()}`,
    content: (
      <div className="mathjax_ignore">
        {backLink}
        <h1 className="h3 my-3">
          {pageTitle}: {getSubmissionFileLabel(file.file_name, file.kind)}
        </h1>
        {originalUrl && usesAnnotationPdfPreview(file.kind) && (
          <p>
            <a href={originalUrl} download={file.file_name}>
              Download original {file.kind === 'image' ? 'image' : 'Word file'}
            </a>
          </p>
        )}
        <Hydrate>
          <PublishedFileViewer
            url={source.url}
            name={source.name}
            expectedSha256={source.expectedSha256}
            savedDocument={source.savedDocument}
            pdfAssets={source.pdfAssets}
          />
        </Hydrate>
      </div>
    ),
  };
}
