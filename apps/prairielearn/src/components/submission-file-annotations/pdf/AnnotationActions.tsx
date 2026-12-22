import Button from 'react-bootstrap/Button';

import type { Annotation } from '../../../lib/submission-file-annotations/pdf.js';
import type {
  RubricEvidence,
  RubricItem,
} from '../../../lib/submission-file-annotations/rubric.js';
import { CommentText } from '../CommentText.js';
import { Icon } from '../Icon.js';
import { RubricEvidencePicker } from '../RubricEvidencePicker.js';
import { ToolbarPopover } from '../ToolbarPopover.js';

import { TOOLS } from './editor-tools.js';

export function AnnotationActions({
  rubric,
  selected,
  onLinkEvidence,
  onDelete,
  onEdit,
  onToggleArrow,
}: {
  rubric?: RubricItem[];
  selected: Annotation[];
  onLinkEvidence: (mark: Annotation, evidence: RubricEvidence | undefined) => void;
  onDelete: () => void;
  onEdit: (annotation: Annotation) => void;
  onToggleArrow: (annotation: Annotation) => void;
}) {
  const annotation = selected.length === 1 ? selected[0] : undefined;
  if (!selected.length) return null;
  return (
    <>
      {annotation && (annotation.kind === 'comment' || annotation.kind === 'text') && (
        <Button size="sm" variant="outline-secondary" onClick={() => onToggleArrow(annotation)}>
          <Icon name={annotation.arrowTip ? 'dash-lg' : 'arrow-up-right'} size={16} />
          {annotation.arrowTip ? 'Remove arrow' : 'Add arrow'}
        </Button>
      )}
      <ToolbarPopover
        label="Selection"
        heading={annotation ? 'Selected annotation' : `${selected.length} annotations selected`}
        icon={<Icon name="bounding-box" size={20} />}
      >
        {(close) => (
          <div className="selection-panel">
            {annotation ? (
              <p className="mb-1">
                {annotation.kind === 'text-highlight'
                  ? 'Text highlight'
                  : (TOOLS.find(({ id }) => id === annotation.kind)?.label ?? 'Comment')}
              </p>
            ) : (
              <p className="mb-1">
                Drag or resize them together. Shift-click to change the selection.
              </p>
            )}
            {annotation?.kind === 'comment' && (
              <p>
                <CommentText text={annotation.text} />
              </p>
            )}
            {annotation?.selectedText && (
              <blockquote className="selection-quote">{annotation.selectedText}</blockquote>
            )}
            {annotation && ['text-highlight', 'comment', 'text'].includes(annotation.kind) && (
              <button
                type="button"
                className="btn btn-sm btn-outline-primary"
                onClick={() => {
                  close();
                  onEdit(annotation);
                }}
              >
                {annotation.kind === 'text-highlight' ? 'Add comment' : 'Edit text'}
              </button>
            )}
            {annotation &&
              !!rubric?.length &&
              !['comment', 'text', 'text-highlight', 'emoji'].includes(annotation.kind) && (
                <RubricEvidencePicker
                  key={annotation.id}
                  items={rubric}
                  linked={annotation.rubricEvidence}
                  onLink={(evidence) => {
                    onLinkEvidence(annotation, evidence);
                    close();
                  }}
                />
              )}
            <button type="button" className="btn btn-sm btn-outline-danger" onClick={onDelete}>
              Delete selected
            </button>
          </div>
        )}
      </ToolbarPopover>
    </>
  );
}
