import { type HTMLAttributes, useEffect, useEffectEvent, useRef } from 'react';

import type { RichTextContent } from '../../../lib/submission-file-annotations/passage.js';

import { selectedSourceOffsets } from './selection.js';

export function usePassageSelection({
  content,
  active,
  close,
  openMark,
}: {
  content: RichTextContent;
  active: boolean;
  close: () => void;
  openMark: (target: EventTarget | null) => boolean;
}) {
  const answerRef = useRef<HTMLElement>(null);

  const outside = useEffectEvent(({ target }: Event) => {
    if (!(target instanceof Element) || target.closest('[data-passage-popover]')) return;
    const trigger = target.closest('article, [data-passage-trigger]');
    if (!trigger?.closest('[data-passage-surface]')?.contains(answerRef.current)) close();
  });

  // The feedback popover is outside the answer in the DOM.
  useEffect(() => {
    if (!active) return;
    const owner = answerRef.current!.ownerDocument;
    const controller = new AbortController();
    owner.addEventListener('pointerdown', outside, { signal: controller.signal });
    return () => controller.abort();
  }, [active]);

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
    onPointerUp(event) {
      if (event.currentTarget.ownerDocument.getSelection()?.isCollapsed === false) return;
      if (!openMark(event.target)) close();
    },
    onKeyDown(event) {
      if ((event.key === 'Enter' || event.key === ' ') && openMark(event.target)) {
        event.preventDefault();
      }
    },
    onClick(event) {
      // Pointer gestures finish on pointerup. An assistive click has no pointer.
      if (event.detail === 0 && openMark(event.target)) event.preventDefault();
    },
  } satisfies HTMLAttributes<HTMLElement>;

  return { answerRef, handlers };
}
