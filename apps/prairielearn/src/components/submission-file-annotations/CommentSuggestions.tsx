import type { RubricEvidence } from '../../lib/submission-file-annotations/rubric.js';

import { RUBRIC_REFERENCE_FONT_SIZE } from './rubric-ui.js';

export function RubricReference({ reference }: { reference: RubricEvidence }) {
  return (
    <span
      role="note"
      aria-label="Referenced rubric item"
      className="d-block mt-2 border rounded bg-body-tertiary text-body text-break px-2 py-1"
      style={{
        width: 'fit-content',
        maxWidth: 'min(100%, 32rem)',
        fontSize: `${RUBRIC_REFERENCE_FONT_SIZE}pt`,
      }}
    >
      <span className="d-flex align-items-center justify-content-between gap-2 text-body-secondary">
        Rubric item
      </span>
      <span className="d-block fw-semibold" style={{ whiteSpace: 'pre-wrap' }}>
        {reference.description}
      </span>
      {reference.explanation && (
        <span className="d-block" style={{ whiteSpace: 'pre-wrap' }}>
          {reference.explanation}
        </span>
      )}
    </span>
  );
}
