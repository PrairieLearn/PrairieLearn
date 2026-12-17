import { type ReactNode } from 'react';
import { Button } from 'react-bootstrap';

import { OverlayTrigger } from '@prairielearn/ui';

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
        <h2 className="h6 mb-0 flex-shrink-0">Scout</h2>
        {title && (
          <span className="course-agent-title gap-2 overflow-hidden">
            <span className="text-body-tertiary flex-shrink-0" aria-hidden="true">
              /
            </span>
            <span className="small text-body-secondary text-truncate" title={title}>
              {title}
            </span>
          </span>
        )}
      </div>
      <div className="d-flex align-items-center gap-2 flex-shrink-0">
        {actions}
        <OverlayTrigger
          placement="bottom"
          tooltip={{ body: 'Close Scout', props: { id: 'scout-close' } }}
        >
          <Button
            variant="scout"
            size="sm"
            className="course-agent-icon-button flex-shrink-0"
            aria-label="Close Scout"
            onClick={onClose}
          >
            <i className="bi bi-x-lg" aria-hidden="true" />
          </Button>
        </OverlayTrigger>
      </div>
    </div>
  );
}
