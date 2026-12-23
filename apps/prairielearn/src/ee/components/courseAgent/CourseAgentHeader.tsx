import { type ReactNode } from 'react';
import { Button } from 'react-bootstrap';

import { ScoutIcon } from './ScoutIcon.js';

export function CourseAgentHeader({
  onClose,
  title,
  actions,
}: {
  onClose: () => void;
  title?: string;
  actions?: ReactNode;
}) {
  return (
    <div className="course-agent-header d-flex align-items-center justify-content-between gap-2 border-bottom px-3 py-2 flex-shrink-0">
      <div className="d-flex align-items-center gap-2 flex-grow-1" style={{ minWidth: 0 }}>
        {/* As tall as the header's small buttons. */}
        <div
          className="d-flex align-items-center justify-content-center flex-shrink-0 rounded-2 bg-primary-subtle"
          style={{ width: '1.9375rem', height: '1.9375rem' }}
        >
          <ScoutIcon size={25} color="#17468b" />
        </div>
        <h2 className="h6 mb-0 flex-shrink-0">Scout</h2>
        {title && (
          <>
            <span className="text-body-tertiary flex-shrink-0" aria-hidden="true">
              /
            </span>
            <span className="small text-body-secondary text-truncate" title={title}>
              {title}
            </span>
          </>
        )}
      </div>
      <div className="d-flex align-items-center gap-2 flex-shrink-0">
        {actions}
        <Button
          variant="outline-secondary"
          size="sm"
          className="course-agent-icon-button"
          aria-label="Close Scout"
          onClick={onClose}
        >
          <i className="bi bi-x-lg" aria-hidden="true" />
        </Button>
      </div>
    </div>
  );
}
