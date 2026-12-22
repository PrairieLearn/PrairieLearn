import { useState } from 'react';
import Button from 'react-bootstrap/Button';

import { getPageAnnotations } from '../../../lib/submission-file-annotations/pdf.js';
import { RubricReference } from '../CommentSuggestions.js';
import { CommentText } from '../CommentText.js';

import { PdfCanvas } from './PdfCanvas.js';
import type { PdfViewProps } from './PdfFile.js';
import { downloadMarkedUpPdf } from './export-pdf.js';

export function PdfAnnotationViewer({ loaded: pdf, initial: document }: PdfViewProps) {
  const [page, setPage] = useState(1);
  const [exporting, setExporting] = useState(false);
  const [error, setError] = useState('');
  const annotations = getPageAnnotations(document, page);
  const notes = annotations.filter(
    (item) =>
      item.rubricEvidence ||
      item.kind === 'text' ||
      item.kind === 'comment' ||
      item.kind === 'emoji' ||
      (item.kind === 'text-highlight' && item.selectedText),
  );
  const total = pdf.pages.length;
  async function download() {
    setExporting(true);
    setError('');
    try {
      await downloadMarkedUpPdf(pdf, document);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not download the marked-up PDF.');
    } finally {
      setExporting(false);
    }
  }
  return (
    <>
      <div className="d-flex flex-wrap align-items-center gap-2 mb-3">
        <Button variant="outline-secondary" disabled={page === 1} onClick={() => setPage(page - 1)}>
          Previous page
        </Button>
        <span role="status">
          Page {page} of {total}
        </span>
        <Button
          variant="outline-secondary"
          disabled={page === total}
          onClick={() => setPage(page + 1)}
        >
          Next page
        </Button>
        <Button variant="primary" disabled={exporting} onClick={() => void download()}>
          {exporting ? 'Preparing download…' : 'Download marked-up PDF'}
        </Button>
      </div>
      {error && <p role="alert">{error}</p>}
      <div className="border bg-white d-inline-block mw-100">
        <PdfCanvas
          pdf={pdf.pdf}
          pageNumber={page}
          width="fit"
          imageRotation={document.imageRotation}
          annotations={annotations.length ? annotations : undefined}
        />
      </div>
      {notes.length > 0 && (
        <section className="mt-3" aria-label={`Feedback on page ${page}`}>
          <h2 className="h5">Feedback on page {page}</h2>
          <ul className="text-break">
            {notes.map((note) => (
              <li key={note.id} className="mb-2" style={{ whiteSpace: 'pre-wrap' }}>
                {note.rects?.length && note.selectedText ? (
                  <div className="text-muted">
                    <span className="visually-hidden">Highlighted passage</span>{' '}
                    <q>{note.selectedText}</q>
                  </div>
                ) : null}
                {note.kind !== 'text-highlight' && <CommentText text={note.text} />}
                {note.rubricEvidence && <RubricReference reference={note.rubricEvidence} />}
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}
