import { type Ref, useId, useRef, useState } from 'react';
import { CloseButton } from 'react-bootstrap';

import {
  type RubricEvidence,
  type RubricItem,
  rubricEvidenceForItem,
} from '../../lib/submission-file-annotations/rubric.js';

import { CommentText } from './CommentText.js';
import { RUBRIC_REFERENCE_FONT_SIZE } from './rubric-ui.js';

export function RubricReference({
  reference,
  onRemove,
  removeButtonRef,
}: {
  reference: RubricEvidence;
  onRemove?: () => void;
  removeButtonRef?: Ref<HTMLButtonElement>;
}) {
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
        {onRemove && (
          <CloseButton
            ref={removeButtonRef}
            aria-label="Remove reference"
            title="Remove reference"
            className="small flex-shrink-0"
            onClick={onRemove}
          />
        )}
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

function Suggestion({
  label,
  points,
  onChoose,
}: {
  label: string;
  points?: number;
  onChoose: () => void;
}) {
  return (
    <li className="list-group-item p-0">
      <button
        type="button"
        className="list-group-item list-group-item-action border-0 px-2 py-1 small text-break"
        aria-label={label}
        onClick={onChoose}
      >
        <CommentText text={label} />
        {points !== undefined && (
          <span className="ms-2 text-body-secondary text-nowrap">
            {points > 0 ? '+' : ''}
            {points} pt
          </span>
        )}
      </button>
    </li>
  );
}

export function CommentSuggestions({
  text,
  inlineCode,
  reuse,
  rubric,
  reference,
  onReferenceChange,
}: {
  text: string;
  inlineCode?: boolean;
  reuse?: {
    comments: string[];
    onChoose: (comment: string) => void;
  };
  rubric?: RubricItem[] | null;
  reference?: RubricEvidence;
  onReferenceChange: (reference: RubricEvidence | undefined) => void;
}) {
  const [showRubric, setShowRubric] = useState(false);
  const referenceButtonRef = useRef<HTMLButtonElement>(null);
  const listId = useId();
  const headingId = useId();
  const canReference = !reference && !!rubric?.length;
  const choosingRubric = showRubric && canReference;
  const existingComments = reuse
    ? [...new Set(reuse.comments.map((comment) => comment.trim()).filter(Boolean))]
    : [];
  const showList = choosingRubric || existingComments.length > 0;
  const prefix = text.trimStart().toLocaleLowerCase();
  const matches = existingComments.filter((comment) =>
    comment.toLocaleLowerCase().startsWith(prefix),
  );

  function changeReference(next: RubricEvidence | undefined) {
    onReferenceChange(next);
    setShowRubric(false);
    // The picker button and the remove button replace each other after React renders.
    requestAnimationFrame(() => referenceButtonRef.current?.focus({ preventScroll: true }));
  }

  return (
    <>
      <CommentText text={text} inlineCode={inlineCode} preview />
      {reference && (
        <RubricReference
          reference={reference}
          removeButtonRef={referenceButtonRef}
          onRemove={() => changeReference(undefined)}
        />
      )}
      {showList && (
        <div className="mt-2">
          <div id={headingId} className="small fw-semibold mb-1">
            {choosingRubric ? 'Rubric items' : 'Existing comments'}
          </div>
          {choosingRubric && (
            <p className="small text-body-secondary mb-1">
              Adding the annotation also selects the item in the grading panel.
            </p>
          )}
          <ul
            id={listId}
            aria-labelledby={headingId}
            className="comment-suggestions list-group overflow-auto mb-0"
          >
            {choosingRubric
              ? rubric.map((item) => (
                  <Suggestion
                    key={item.id}
                    label={item.description}
                    points={item.points}
                    onChoose={() => changeReference(rubricEvidenceForItem(item))}
                  />
                ))
              : matches.map((comment) => (
                  <Suggestion
                    key={comment}
                    label={comment}
                    onChoose={() => reuse?.onChoose(comment)}
                  />
                ))}
            {!choosingRubric && matches.length === 0 && (
              <li className="list-group-item px-2 py-1 small text-body-secondary">
                No matching comments.
              </li>
            )}
          </ul>
        </div>
      )}
      {canReference && (
        <button
          ref={referenceButtonRef}
          type="button"
          className="btn btn-sm btn-outline-secondary w-100 mt-2"
          aria-controls={showList ? listId : undefined}
          onClick={() => setShowRubric(!choosingRubric)}
        >
          {choosingRubric ? 'Close rubric items' : 'Reference rubric item'}
        </button>
      )}
    </>
  );
}
