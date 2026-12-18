import type { ReactNode } from 'react';

import { renderHtml } from '@prairielearn/react';

import { INITIAL_SUBMISSION_FILE_COUNT } from '../lib/submission-files.js';

import { NotebookPreviewButton } from './NotebookPreviewButton.js';

function SubmissionFileList({ children }: { children: ReactNode[] }) {
  const remaining = children.length - INITIAL_SUBMISSION_FILE_COUNT;
  return (
    <>
      <ul className="list-unstyled mb-0">{children.slice(0, INITIAL_SUBMISSION_FILE_COUNT)}</ul>
      {remaining > 0 && (
        <details className="mt-1">
          <summary>
            {remaining} more {remaining === 1 ? 'file' : 'files'}
          </summary>
          <ul className="list-unstyled mb-0">{children.slice(INITIAL_SUBMISSION_FILE_COUNT)}</ul>
        </details>
      )}
    </>
  );
}

export function SubmissionFileDownloads({
  fileNames,
  urlPrefix,
  instanceQuestionId,
  submissionId,
}: {
  fileNames: string[];
  urlPrefix: string;
  instanceQuestionId: string;
  submissionId: string;
}) {
  const baseUrl = `${urlPrefix}/instance_question/${instanceQuestionId}/submission/${submissionId}/file`;
  return renderHtml(
    <SubmissionFileList>
      {fileNames.map((name) => {
        const url = `${baseUrl}/${encodeURIComponent(name)}`;
        return (
          <li key={name} className="d-flex flex-wrap align-items-center gap-2">
            <a href={url} download={name} className="text-break">
              <i className="bi bi-download me-1" aria-hidden="true" />
              {name}
            </a>
            <NotebookPreviewButton name={name} url={url} />
          </li>
        );
      })}
    </SubmissionFileList>,
  );
}
