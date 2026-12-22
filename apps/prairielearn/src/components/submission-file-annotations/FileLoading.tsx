import { Card, Spinner } from 'react-bootstrap';

import {
  type SubmissionAnnotationKind,
  usesPassageAnnotations,
} from '../../lib/submission-files.js';

import { Icon } from './Icon.js';

export function FileLoading({
  file,
  children,
}: {
  file?: { fileName: string; kind: SubmissionAnnotationKind };
  children: string;
}) {
  return (
    <Card>
      {file && usesPassageAnnotations(file.kind) && (
        <Card.Header as="h3" className="h6 mb-0 py-3 bg-body-tertiary text-break">
          <Icon
            name={file.kind === 'code' ? 'file-earmark-code' : 'file-earmark-text'}
            className="me-2"
          />
          {file.fileName}
        </Card.Header>
      )}
      <Card.Body
        role="status"
        className="d-flex align-items-center justify-content-center gap-2 py-4 small text-body-secondary"
      >
        <Spinner size="sm" aria-hidden="true" />
        {children}
      </Card.Body>
    </Card>
  );
}
