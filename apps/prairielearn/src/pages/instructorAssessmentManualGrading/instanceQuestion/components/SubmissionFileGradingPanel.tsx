import { useId, useRef, useState } from 'react';
import Button from 'react-bootstrap/Button';
import Form from 'react-bootstrap/Form';

import { NotebookPreviewButton } from '../../../../components/NotebookPreviewButton.js';
import {
  INITIAL_SUBMISSION_FILE_COUNT,
  getAnnotationFileKey,
} from '../../../../lib/submission-files.js';
import {
  type FileAnnotationLocation,
  getFileAnnotationUrl,
  groupSubmittedFiles,
} from '../instanceQuestion.shared.js';
import type { SubmittedGradingFile } from '../submission-file-grading.js';

export function SubmissionFileGradingPanel({
  files,
  editor,
}: {
  files: SubmittedGradingFile[];
  editor?: FileAnnotationLocation;
}) {
  const [search, setSearch] = useState('');
  const query = search.trim().toLowerCase();
  const matches = query
    ? files.filter(
        ({ fileName, label }) =>
          label.toLowerCase().includes(query) || fileName.toLowerCase().includes(query),
      )
    : files;
  const groups = groupSubmittedFiles(matches, 'Text submissions');

  return (
    <section
      id="submitted-files"
      className="m-2 m-sm-3 border rounded overflow-hidden"
      aria-label="Submitted files"
    >
      <h2 className="card-header rounded-0 h6">
        Submitted files{' '}
        {files.length > INITIAL_SUBMISSION_FILE_COUNT && (
          <span className="text-body-secondary">({files.length})</span>
        )}
      </h2>
      {files.some((file) => file.kind === 'html' || file.kind === 'code') && (
        <div className="card-body py-2 small text-body-secondary">
          Grading a submission includes saved annotations in the feedback. Group grading leaves file
          feedback unchanged.
        </div>
      )}
      {files.length > INITIAL_SUBMISSION_FILE_COUNT && (
        <div className="px-3 py-2">
          <Form.Control
            type="search"
            size="sm"
            aria-label="Search submitted files"
            placeholder="Search submitted files"
            value={search}
            onKeyDown={(event) => {
              // Searching shouldn't submit the surrounding question form.
              if (event.key === 'Enter') event.preventDefault();
            }}
            onChange={(event) => setSearch(event.currentTarget.value)}
          />
        </div>
      )}
      {groups.map((group) => (
        <FileList
          key={`${group.title}:${query}`}
          title={groups.length > 1 ? group.title : undefined}
          files={group.files}
          editor={editor}
        />
      ))}
      {matches.length === 0 && (
        <div className="card-body" role="status">
          No matching files
        </div>
      )}
    </section>
  );
}
SubmissionFileGradingPanel.displayName = 'SubmissionFileGradingPanel';

function FileList({
  title,
  files,
  editor,
}: {
  title?: string;
  files: SubmittedGradingFile[];
  editor?: FileAnnotationLocation;
}) {
  const [expanded, setExpanded] = useState(false);
  const listRef = useRef<HTMLUListElement>(null);
  const listId = useId();
  const headingId = useId();
  const visible = expanded ? files : files.slice(0, INITIAL_SUBMISSION_FILE_COUNT);
  return (
    <>
      {title && (
        <h3 id={headingId} className="h6 mb-0 border-top px-3 py-2">
          {title}
        </h3>
      )}
      <ul ref={listRef} id={listId} className="list-group list-group-flush" aria-label={title}>
        {visible.map(({ fileName, label, url, kind }) => {
          const supported = kind === 'html' || kind === 'code';
          const action = kind === 'code' ? 'Review' : 'Annotate';
          const link =
            editor && supported
              ? {
                  href: getFileAnnotationUrl(editor, fileName),
                  'data-annotation-editor-link': getAnnotationFileKey({ kind, fileName }),
                }
              : null;
          return (
            <li
              key={fileName}
              className="list-group-item bg-body-tertiary ps-4 d-flex flex-wrap align-items-center justify-content-between gap-2"
            >
              {link ? (
                <a {...link} className="text-break">
                  {label}
                </a>
              ) : (
                <a href={url} className="text-break" target="_blank" rel="noreferrer">
                  {label}
                </a>
              )}
              <div className="d-flex align-items-center gap-2">
                {link && (
                  <a
                    {...link}
                    className="btn btn-outline-primary btn-sm"
                    aria-label={`${action} ${label}`}
                  >
                    <i className="bi bi-pencil me-1" aria-hidden="true" />
                    {action}
                  </a>
                )}
                {supported && !editor && (
                  <span className="small text-body-secondary">
                    Student data editor permission is required to {action.toLowerCase()}.
                  </span>
                )}
                <NotebookPreviewButton name={fileName} url={url} />
                <a
                  className="btn btn-outline-secondary btn-sm"
                  href={url}
                  download={fileName}
                  aria-label={`Download original ${label}`}
                  title={label !== fileName ? fileName : undefined}
                >
                  <i className="bi bi-download me-1" aria-hidden="true" />
                  Download
                </a>
              </div>
            </li>
          );
        })}
      </ul>
      {files.length > INITIAL_SUBMISSION_FILE_COUNT && (
        <div className="card-footer">
          <Button
            type="button"
            variant="outline-secondary"
            size="sm"
            aria-controls={listId}
            aria-describedby={title ? headingId : undefined}
            aria-expanded={expanded}
            onClick={(event) => {
              const button = event.currentTarget;
              setExpanded(!expanded);
              // Rows are inserted or removed above the button, which can move it far offscreen.
              if (expanded) {
                requestAnimationFrame(() => button.scrollIntoView({ block: 'nearest' }));
              } else if (event.detail === 0) {
                requestAnimationFrame(() => {
                  listRef.current?.children[INITIAL_SUBMISSION_FILE_COUNT]
                    ?.querySelector('a')
                    ?.focus();
                });
              }
            }}
          >
            {expanded ? 'Show fewer files' : `Show all ${files.length} files`}
          </Button>
        </div>
      )}
    </>
  );
}
