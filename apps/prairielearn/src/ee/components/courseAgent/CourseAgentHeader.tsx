import { type ReactNode } from 'react';
import { Button } from 'react-bootstrap';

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
    <div className="course-agent-header d-flex align-items-center justify-content-between gap-2 border-bottom flex-shrink-0">
      <div className="d-flex align-items-center gap-2 flex-grow-1" style={{ minWidth: 0 }}>
        <Button
          variant="ghost"
          size="sm"
          className="course-agent-icon-button text-body-secondary flex-shrink-0"
          aria-label="Close Scout"
          onClick={onClose}
        >
          <i className="bi bi-x-lg" aria-hidden="true" />
        </Button>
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
      {actions && <div className="d-flex align-items-center gap-1 flex-shrink-0">{actions}</div>}
    </div>
  );
}
