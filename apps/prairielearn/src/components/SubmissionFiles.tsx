import type { ReactNode } from 'react';
import Button from 'react-bootstrap/Button';

import { renderHtml } from '@prairielearn/react';

import {
  INITIAL_SUBMISSION_FILE_COUNT,
  withSubmissionFileLabels,
} from '../lib/submission-files.js';
import type { ManualGradePublication } from '../models/manual-grading-publication.js';
import type { PublishedSubmissionFileAnnotation } from '../models/submission-file-annotation-revision.js';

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

export function getAnnotationLinks(
  files: ManualGradePublication['files'],
  {
    instanceQuestionUrl,
    submissionId,
    gradingJobId,
  }: { instanceQuestionUrl: string; submissionId: string; gradingJobId: string },
) {
  const baseUrl = `${instanceQuestionUrl}/grading_history/${submissionId}/publication/${gradingJobId}/file`;
  return withSubmissionFileLabels(files).map(({ id, label }) => ({
    id,
    label,
    href: `${baseUrl}/${id}`,
  }));
}

export function AnnotatedSubmissionFiles({
  files,
  instanceQuestionUrl,
}: {
  files: PublishedSubmissionFileAnnotation[];
  instanceQuestionUrl: string;
}) {
  // Each submitted answer lists the files from a single grade.
  const { submission_id: submissionId, grading_job_id: gradingJobId } = files[0];
  const links = getAnnotationLinks(
    files.map(({ id, file_name, kind }) => ({ id, fileName: file_name, kind })),
    { instanceQuestionUrl, submissionId, gradingJobId },
  );
  return renderHtml(
    <section className="border-top mt-3 pt-3" aria-label="Grading annotations">
      <details>
        <summary className="mb-1">
          <h3 className="h6 d-inline">Grading annotations ({links.length})</h3>
        </summary>
        <SubmissionFileList>
          {links.map(({ id, label, href }) => (
            <li key={id} className="d-flex flex-wrap align-items-center gap-2 py-1">
              <span className="text-break me-auto">{label}</span>
              <Button
                variant="outline-secondary"
                size="sm"
                href={href}
                target="_blank"
                rel="noreferrer"
                aria-label={`View annotations on ${label}`}
                title="Open in a new tab"
              >
                View annotations <i className="bi bi-box-arrow-up-right ms-1" aria-hidden="true" />
              </Button>
            </li>
          ))}
        </SubmissionFileList>
      </details>
    </section>,
  );
}
