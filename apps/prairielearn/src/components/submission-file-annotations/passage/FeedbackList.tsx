import clsx from 'clsx';

import type { RichTextAnnotationDocument } from '../../../lib/submission-file-annotations/passage.js';
import { RubricReference } from '../CommentSuggestions.js';
import { CommentText } from '../CommentText.js';

export function FeedbackList({
  document,
  prefix,
  activeId,
  onSelect,
}: {
  document: RichTextAnnotationDocument;
  prefix: string;
  activeId?: string | null;
  onSelect?: (annotation: RichTextAnnotationDocument['annotations'][number]) => void;
}) {
  return (
    <section aria-label="Passage feedback">
      <h3 className="h6">Passage feedback ({document.annotations.length})</h3>
      {document.annotations.length === 0 ? (
        <p className="small text-body-secondary">No comments or highlights yet.</p>
      ) : (
        <ol className="list-group list-unstyled mb-3">
          {document.annotations.map((annotation) => {
            const active = annotation.id === activeId;
            return (
              <li key={annotation.id} className="list-group-item p-0">
                <a
                  href={`#${prefix}-${annotation.id}`}
                  className={clsx(
                    'list-group-item-action d-block p-2 text-break text-decoration-none',
                    active && 'bg-primary-subtle text-primary-emphasis',
                  )}
                  aria-current={active || undefined}
                  data-passage-trigger
                  onClick={(event) => {
                    if (
                      !onSelect ||
                      event.button !== 0 ||
                      event.altKey ||
                      event.ctrlKey ||
                      event.metaKey ||
                      event.shiftKey
                    ) {
                      return;
                    }
                    event.preventDefault();
                    onSelect(annotation);
                  }}
                >
                  <span className="d-block border-start border-2 ps-2 small text-body-secondary">
                    “{annotation.quote}”
                  </span>
                  {(annotation.comment || !annotation.rubricEvidence) && (
                    <span className="d-block mt-2">
                      <CommentText text={annotation.comment || 'Highlight'} />
                    </span>
                  )}
                  {annotation.rubricEvidence && (
                    <RubricReference reference={annotation.rubricEvidence} />
                  )}
                </a>
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}
