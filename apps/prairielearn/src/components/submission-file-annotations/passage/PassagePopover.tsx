import {
  type VirtualElement,
  arrow,
  autoUpdate,
  computePosition,
  flip,
  hide,
  inline,
  offset,
  shift,
} from '@floating-ui/dom';
import clsx from 'clsx';
import {
  type ReactNode,
  type RefObject,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
} from 'react';
import CloseButton from 'react-bootstrap/CloseButton';
import { createPortal } from 'react-dom';

import {
  MAX_RICH_TEXT_COMMENT,
  type TextAnchor,
  codeLineRange,
} from '../../../lib/submission-file-annotations/passage.js';
import type { RubricEvidence } from '../../../lib/submission-file-annotations/rubric.js';
import { RubricReference } from '../CommentSuggestions.js';
import { CommentInput, CommentText } from '../CommentText.js';

import { activePassageRange } from './selection.js';

interface CommentEditing {
  onChange: (text: string) => void;
  onSave: () => void;
  canSave: boolean;
  onRemove?: () => void;
}

export function PassagePopover({
  anchor,
  comment,
  codeSource,
  reference,
  passagePicker,
  children,
  editing,
  answerRef,
  focusOnOpen,
  onClose,
}: {
  answerRef: RefObject<HTMLElement | null>;
  anchor: TextAnchor;
  comment: string;
  codeSource?: string;
  reference?: RubricEvidence;
  focusOnOpen?: boolean;
  passagePicker?: ReactNode;
  children?: ReactNode;
  onClose: () => void;
  editing?: CommentEditing;
}) {
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const arrowRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const root = answerRef.current;
  const pane = editing ? (root?.closest('section') ?? undefined) : undefined;

  const dismiss = useEffectEvent(onClose);

  // The dialog is portaled outside the scrollable answer. Follow its range as the pane
  // moves and let keyboard users Tab to it from the passage or Find result.
  useLayoutEffect(() => {
    const popup = popoverRef.current;
    const pointer = arrowRef.current;
    if (!root || !popup || !pointer) return;
    const range = activePassageRange(root);
    if (!range) return;

    const owner = root.ownerDocument;
    const field = inputRef.current ?? closeRef.current!;
    const handleKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      const target = owner.activeElement;
      const inside = root.closest('[data-passage-surface]')?.contains(target);
      if (target !== owner.body && !inside && !popup.contains(target)) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        dismiss();
      } else if (
        event.key === 'Tab' &&
        !event.shiftKey &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey
      ) {
        const trigger = target === owner.body ? owner.getSelection()?.anchorNode : target;
        if (!root.contains(trigger ?? null) && !target?.closest('[data-passage-trigger]')) return;
        if (popup.style.visibility !== 'visible') return;
        event.preventDefault();
        field.focus({ preventScroll: true });
      }
    };
    const inCodeReview = !!pane?.closest('.annotation-code-files');
    const position: VirtualElement = {
      contextElement: root,
      getBoundingClientRect: () => range.getBoundingClientRect(),
      getClientRects: () => range.getClientRects(),
    };
    let generation = 0;
    let shouldFocus = focusOnOpen;
    const update = () => {
      const current = ++generation;
      // Stay within the answer column horizontally, with the full viewport available above or below the passage.
      const column = pane?.getBoundingClientRect();
      const boundary = column && {
        x: column.left,
        y: 0,
        width: column.width,
        height: owner.documentElement.clientHeight,
      };
      if (column) popup.style.maxWidth = `${column.width - 16}px`;
      void computePosition(position, popup, {
        placement: 'bottom-start',
        strategy: 'fixed',
        middleware: [
          inline(),
          offset(8),
          // Let shift handle horizontal overflow so a wide code comment doesn't cover the toolbar.
          flip({ padding: 8, boundary, crossAxis: !inCodeReview }),
          shift({ padding: 8, boundary, crossAxis: true }),
          arrow({ element: pointer, padding: 10 }),
          hide(),
        ],
      }).then(({ x, y, placement, middlewareData }) => {
        if (generation !== current) return;
        popup.style.left = `${x}px`;
        popup.style.top = `${y}px`;
        popup.dataset.popperPlacement = placement;
        // A wrapping draft status or the on-screen keyboard can push the passage out of view mid-edit.
        const hidePopup =
          middlewareData.hide?.referenceHidden && !popup.contains(owner.activeElement);
        popup.style.visibility = hidePopup ? 'hidden' : 'visible';
        pointer.style.left = `${middlewareData.arrow?.x ?? 0}px`;
        if (shouldFocus && !middlewareData.hide?.referenceHidden) {
          shouldFocus = false;
          field.focus({ preventScroll: true });
        }
      });
    };
    const stop = autoUpdate(position, popup, update);
    popup.addEventListener('focusout', update);
    owner.addEventListener('keydown', handleKey);
    return () => {
      ++generation;
      popup.removeEventListener('focusout', update);
      owner.removeEventListener('keydown', handleKey);
      stop();
    };
  }, [root, pane, anchor, focusOnOpen]);

  const source = editing ? codeSource : undefined;
  // Only walk the source when the selection changes, not on each comment keystroke.
  const lines = useMemo(() => {
    if (source == null) return;
    const lastLine = source.slice(0, anchor.end - 1).split('\n').length;
    return codeLineRange(anchor.quote, lastLine);
  }, [source, anchor]);
  const codeTitle = lines ? `Comment on ${lines}` : undefined;
  const quote = !lines && (
    <blockquote
      className="border-start ps-2 mb-2 small text-body-secondary text-break overflow-auto"
      style={{ maxHeight: '4rem', whiteSpace: 'pre-wrap' }}
    >
      {anchor.quote}
    </blockquote>
  );
  const empty = !comment.trim() && !reference;

  if (!root) return null;
  return createPortal(
    <div
      ref={popoverRef}
      role="dialog"
      aria-label={editing ? (codeTitle ?? 'Add a comment') : 'Passage annotation'}
      className={clsx('popover bs-popover-auto shadow', editing && 'annotation-comment-popover')}
      style={{
        position: 'fixed',
        top: 0,
        left: 0,
        visibility: 'hidden',
        width: editing ? undefined : 'min(21rem, calc(100vw - 1rem))',
        maxWidth: 'none',
      }}
      data-passage-popover
    >
      <div ref={arrowRef} className="popover-arrow" aria-hidden="true" hidden={!!editing} />
      <div className="overflow-auto" style={{ maxHeight: 'calc(100dvh - 1rem)' }}>
        {!editing && (
          <div className="popover-header d-flex align-items-center justify-content-between gap-2">
            <h3 className="h6 m-0">Passage annotation</h3>
            <CloseButton ref={closeRef} aria-label="Close annotation" onClick={onClose} />
          </div>
        )}
        <div className="popover-body">
          {passagePicker}
          {editing ? (
            <>
              <CommentInput
                ref={inputRef}
                codeTitle={codeTitle}
                maxLength={MAX_RICH_TEXT_COMMENT}
                value={comment}
                onClose={onClose}
                onChange={(event) => editing.onChange(event.target.value)}
              >
                {quote}
              </CommentInput>
              {children}
              <CommentActions editing={editing} empty={empty} />
            </>
          ) : (
            <>
              {quote}
              {(comment || !reference) && (
                <p className="text-break mb-0">
                  <CommentText
                    text={comment || 'Highlighted passage.'}
                    inlineCode={codeSource != null}
                  />
                </p>
              )}
              {reference && <RubricReference reference={reference} />}
            </>
          )}
        </div>
      </div>
    </div>,
    root.ownerDocument.body,
  );
}

function CommentActions({ editing, empty }: { editing: CommentEditing; empty: boolean }) {
  return (
    <div className="mt-2 d-flex align-items-center gap-2 flex-wrap">
      <button
        type="button"
        disabled={!editing.canSave || (!editing.onRemove && empty)}
        className="btn btn-primary btn-sm"
        onClick={editing.onSave}
      >
        {editing.onRemove ? 'Save changes' : 'Add comment'}
      </button>
      {editing.onRemove && (
        <button type="button" className="btn btn-outline-danger btn-sm" onClick={editing.onRemove}>
          Remove annotation
        </button>
      )}
    </div>
  );
}
