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
        <span className="course-agent-header-icon d-inline-flex flex-shrink-0">
          <ScoutIcon size={32} />
        </span>
        <div className="d-flex align-items-baseline gap-2 overflow-hidden">
          <h2 className="h6 mb-0 flex-shrink-0">Scout</h2>
          {title && (
            <span
              className="course-agent-title small text-body-secondary text-truncate border-start ps-2 lh-sm"
              title={title}
            >
              {title}
            </span>
          )}
        </div>
      </div>
      <div className="d-flex align-items-center gap-2 flex-shrink-0">
        {actions}
        <Button
          data-bs-toggle="tooltip"
          data-bs-placement="bottom"
          data-bs-custom-class="scout-tooltip"
          data-bs-title="Close Scout"
          variant="scout"
          size="sm"
          className="course-agent-icon-button flex-shrink-0"
          aria-label="Close Scout"
          onClick={onClose}
        >
          <i className="bi bi-x-lg" aria-hidden="true" />
        </Button>
      </div>
    </div>
  );
}
