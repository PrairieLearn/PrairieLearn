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
import { type RefObject, useEffectEvent, useLayoutEffect, useRef } from 'react';
import CloseButton from 'react-bootstrap/CloseButton';
import { createPortal } from 'react-dom';

import type { TextAnchor } from '../../../lib/submission-file-annotations/passage.js';
import type { RubricEvidence } from '../../../lib/submission-file-annotations/rubric.js';
import { RubricReference } from '../CommentSuggestions.js';
import { CommentText } from '../CommentText.js';

import { activePassageRange } from './selection.js';

export function PassagePopover({
  anchor,
  comment,
  codeSource,
  reference,
  answerRef,
  onClose,
}: {
  answerRef: RefObject<HTMLElement | null>;
  anchor: TextAnchor;
  comment: string;
  codeSource?: string;
  reference?: RubricEvidence;
  onClose: () => void;
}) {
  const popoverRef = useRef<HTMLDivElement>(null);
  const arrowRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const root = answerRef.current;

  const dismiss = useEffectEvent(onClose);

  // The dialog is portaled outside the scrollable answer. Follow its range as the pane
  // moves and let keyboard users Tab to it from the passage.
  useLayoutEffect(() => {
    const popup = popoverRef.current;
    const pointer = arrowRef.current;
    if (!root || !popup || !pointer) return;
    const range = activePassageRange(root);
    if (!range) return;

    const owner = root.ownerDocument;
    const field = closeRef.current!;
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
    const position: VirtualElement = {
      contextElement: root,
      getBoundingClientRect: () => range.getBoundingClientRect(),
      getClientRects: () => range.getClientRects(),
    };
    let generation = 0;
    let shouldFocus = true;
    const update = () => {
      const current = ++generation;
      void computePosition(position, popup, {
        placement: 'bottom-start',
        strategy: 'fixed',
        middleware: [
          inline(),
          offset(8),
          flip({ padding: 8 }),
          shift({ padding: 8, crossAxis: true }),
          arrow({ element: pointer, padding: 10 }),
          hide(),
        ],
      }).then(({ x, y, placement, middlewareData }) => {
        if (generation !== current) return;
        popup.style.left = `${x}px`;
        popup.style.top = `${y}px`;
        popup.dataset.popperPlacement = placement;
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
  }, [root, anchor]);

  if (!root) return null;
  return createPortal(
    <div
      ref={popoverRef}
      role="dialog"
      aria-label="Passage annotation"
      className="popover bs-popover-auto shadow"
      style={{
        position: 'fixed',
        top: 0,
        left: 0,
        visibility: 'hidden',
        width: 'min(21rem, calc(100vw - 1rem))',
        maxWidth: 'none',
      }}
      data-passage-popover
    >
      <div ref={arrowRef} className="popover-arrow" aria-hidden="true" />
      <div className="overflow-auto" style={{ maxHeight: 'calc(100dvh - 1rem)' }}>
        <div className="popover-header d-flex align-items-center justify-content-between gap-2">
          <h3 className="h6 m-0">Passage annotation</h3>
          <CloseButton ref={closeRef} aria-label="Close annotation" onClick={onClose} />
        </div>
        <div className="popover-body">
          <blockquote
            className="border-start ps-2 mb-2 small text-body-secondary text-break overflow-auto"
            style={{ maxHeight: '4rem', whiteSpace: 'pre-wrap' }}
          >
            {anchor.quote}
          </blockquote>
          {(comment || !reference) && (
            <p className="text-break mb-0">
              <CommentText
                text={comment || 'Highlighted passage.'}
                inlineCode={codeSource != null}
              />
            </p>
          )}
          {reference && <RubricReference reference={reference} />}
        </div>
      </div>
    </div>,
    root.ownerDocument.body,
  );
}
