import { useLayoutEffect, useRef } from 'react';

import type { Annotation } from '../../../lib/submission-file-annotations/pdf.js';
import type {
  RubricEvidence,
  RubricItem,
} from '../../../lib/submission-file-annotations/rubric.js';
import { CommentSuggestions } from '../CommentSuggestions.js';
import { CommentInput } from '../CommentText.js';

import type { PagePoint } from './page-layout.js';

export interface TextDraft extends PagePoint {
  page: number;
  kind: 'text' | 'comment';
  action: 'add' | 'edit';
  id?: string;
  text: string;
  rubricEvidence?: RubricEvidence;
  selection?: Annotation;
  arrowTip?: PagePoint;
}

export function TextComposer({
  draft,
  comments,
  rubric,
  onChange,
  onSave,
  onCancel,
}: {
  draft: TextDraft;
  comments: string[];
  rubric?: RubricItem[];
  onChange: (draft: TextDraft) => void;
  onSave: (text: string) => void;
  onCancel: () => void;
}) {
  const inputRef = useRef<HTMLTextAreaElement>(null);

  // Keep the caret in the note as suggestions and math previews change its height.
  useLayoutEffect(() => {
    inputRef.current!.focus({ preventScroll: true });
  }, []);

  return (
    <div className="popover-body" onPointerDown={(event) => event.stopPropagation()}>
      <CommentInput
        ref={inputRef}
        value={draft.text}
        maxLength={4000}
        onClose={onCancel}
        onChange={(event) => onChange({ ...draft, text: event.target.value })}
        onKeyDown={(event) => {
          if (event.key === 'Escape') onCancel();
          if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            onSave(draft.text);
          }
        }}
      />
      <CommentSuggestions
        text={draft.text}
        reuse={{ comments, onChoose: onSave }}
        rubric={rubric}
        reference={draft.rubricEvidence}
        onReferenceChange={(rubricEvidence) => onChange({ ...draft, rubricEvidence })}
      />
      <div className="mt-2 d-flex align-items-center gap-2 flex-wrap">
        <button
          type="button"
          className="btn btn-sm btn-primary"
          disabled={!draft.text.trim() && !draft.rubricEvidence}
          onClick={() => onSave(draft.text)}
        >
          {draft.action === 'edit' ? 'Save note' : 'Add comment'}
        </button>
      </div>
    </div>
  );
}
