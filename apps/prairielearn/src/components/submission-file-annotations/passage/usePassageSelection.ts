import { type HTMLAttributes, type PointerEvent, useEffect, useEffectEvent, useRef } from 'react';

import type {
  RichTextContent,
  TextAnchor,
} from '../../../lib/submission-file-annotations/passage.js';

import { readSelectedPassage, selectCodeLines, selectedSourceOffsets } from './selection.js';

export function usePassageSelection({
  content,
  active,
  pending,
  highlighting,
  onSelect,
  canChangePassage,
  close,
  openMark,
  openById,
}: {
  content: RichTextContent;
  active: boolean;
  pending: boolean;
  highlighting: boolean;
  onSelect?: (passage: TextAnchor | null, backward: boolean) => void;
  canChangePassage: () => boolean;
  close: () => void;
  openMark: (target: EventTarget | null) => boolean;
  openById: (id: string) => void;
}) {
  const answerRef = useRef<HTMLElement>(null);

  // A keyboard selection or rubric jump can move between answers without a pointer event.
  function closeIfOtherFile(target: Node) {
    if (!active || pending) return;
    const element = target instanceof Element ? target : target.parentElement;
    const surface = element?.closest('[data-passage-surface], .submission-file-annotation-editor');
    if (surface && !surface.contains(answerRef.current)) close();
  }

  function selectText() {
    const answer = answerRef.current;
    const selection = answer?.ownerDocument.getSelection();
    if (!onSelect || !answer || !selection?.rangeCount || selection.isCollapsed) return;
    const range = selection.getRangeAt(0);
    if (!answer.contains(range.commonAncestorContainer)) {
      closeIfOtherFile(range.commonAncestorContainer);
      return;
    }
    const passage = readSelectedPassage(answer, content, range);
    onSelect(
      passage,
      selection.anchorNode === range.endContainer && selection.anchorOffset === range.endOffset,
    );
  }

  const gestureRef = useRef<{
    pointerId: number;
    lines?: { first: HTMLElement; last: HTMLElement };
  } | null>(null);
  function startSelection(event: PointerEvent<HTMLElement>) {
    if (gestureRef.current?.lines || !event.isPrimary || event.button !== 0) return;
    const target = event.target;
    if (!(target instanceof HTMLElement) || target.dataset.codeCommentId) return;
    const row = target.matches('button.annotation-line-number') ? target.parentElement : null;
    if (row) {
      event.preventDefault();
      if (!canChangePassage()) return;
      if (active) close();
      target.focus({ preventScroll: true });
      selectCodeLines(row, row);
    }
    // The pointer may be released outside the answer, including while selecting native text.
    event.currentTarget.setPointerCapture(event.pointerId);
    gestureRef.current = {
      pointerId: event.pointerId,
      lines: row ? { first: row, last: row } : undefined,
    };
  }

  function extendSelection(event: PointerEvent<HTMLElement>) {
    const drag = gestureRef.current;
    const answer = event.currentTarget;
    if (!drag?.lines || drag.pointerId !== event.pointerId) return;
    // Pointer capture targets the article, even as the pointer crosses other rows.
    const row = answer.ownerDocument
      .elementFromPoint(event.clientX, event.clientY)
      ?.closest<HTMLElement>('.annotation-code-line');
    const { lines } = drag;
    if (row && answer.contains(row) && row !== lines.last) {
      lines.last = row;
      selectCodeLines(lines.first, row);
    }
  }

  function finishGesture(event: PointerEvent<HTMLElement>) {
    const drag = gestureRef.current;
    if (drag?.pointerId !== event.pointerId) return;
    const answer = event.currentTarget;
    if (drag.lines) {
      extendSelection(event);
      selectCodeLines(drag.lines.first, drag.lines.last);
    }
    gestureRef.current = null;
    if (drag.lines || answer.ownerDocument.getSelection()?.isCollapsed === false) {
      return selectText();
    }
    const target = answer.ownerDocument.elementFromPoint(event.clientX, event.clientY);
    if (answer.contains(target) && !openMark(target) && !pending) close();
  }

  function cancelSelection(event: PointerEvent<HTMLElement>) {
    if (gestureRef.current?.pointerId !== event.pointerId) return;
    if (gestureRef.current.lines) {
      event.currentTarget.ownerDocument.getSelection()?.removeAllRanges();
    }
    gestureRef.current = null;
  }

  const selectionChanged = useEffectEvent(() => {
    // A selectionchange also fires for intermediate ranges and programmatic selections.
    if (!gestureRef.current && !highlighting) selectText();
  });

  const outside = useEffectEvent(({ target, type }: Event) => {
    if (!(target instanceof Element)) return;
    if (type === 'focusin') return closeIfOtherFile(target);
    if (
      target.closest('[data-passage-popover], .js-selectable-rubric-item-label[draggable=true]')
    ) {
      return;
    }
    const trigger = target.closest('article, [data-passage-trigger]');
    if (!trigger?.closest('[data-passage-surface]')?.contains(answerRef.current)) close();
  });

  const listenForSelection = !!onSelect && !highlighting;
  // Only the open passage needs to listen for dismissal, including a jump to another file.
  useEffect(() => {
    const owner = answerRef.current!.ownerDocument;
    const controller = new AbortController();
    const { signal } = controller;
    if (listenForSelection) owner.addEventListener('selectionchange', selectionChanged, { signal });
    if (active && !pending) {
      owner.addEventListener('pointerdown', outside, { signal });
      owner.addEventListener('focusin', outside, { signal });
    }
    return () => controller.abort();
  }, [active, pending, listenForSelection]);

  const handlers = {
    onCopy(event) {
      // Browsers can insert blank lines where a selection crosses inline comments.
      const answer = event.currentTarget;
      const selection = answer.ownerDocument.getSelection();
      if (!content.codeLanguage || !selection?.rangeCount) return;
      const offsets = selectedSourceOffsets(answer, selection.getRangeAt(0));
      if (!offsets) return;
      event.clipboardData.setData('text/plain', content.text.slice(offsets.start, offsets.end));
      event.preventDefault();
    },
    onPointerDown: startSelection,
    onPointerMove: extendSelection,
    onPointerUp: finishGesture,
    onPointerCancel: cancelSelection,
    onLostPointerCapture: cancelSelection,
    onKeyDown(event) {
      if ((event.key === 'Enter' || event.key === ' ') && openMark(event.target)) {
        event.preventDefault();
      }
    },
    onClick(event) {
      const target = event.target;
      if (!(target instanceof HTMLElement)) return;
      if (target.dataset.codeCommentId) return openById(target.dataset.codeCommentId);
      // Pointer gestures finish on pointerup. A keyboard or assistive click has no pointer.
      if (event.detail !== 0) return;
      if (target.matches('button.annotation-line-number')) {
        const row = target.parentElement!;
        selectCodeLines(row, row);
        selectText();
      } else if (openMark(target)) {
        event.preventDefault();
      }
    },
  } satisfies HTMLAttributes<HTMLElement>;

  return { answerRef, handlers };
}
