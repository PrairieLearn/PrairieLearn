import { useId, useLayoutEffect, useRef, useState } from 'react';

import type {
  RichTextAnnotationDocument,
  RichTextContent,
} from '../../../lib/submission-file-annotations/passage.js';

import { Answer } from './Answer.js';
import { FeedbackList } from './FeedbackList.js';
import { PassagePopover } from './PassagePopover.js';
import { showSelectedPassage } from './selection.js';
import { usePassageSelection } from './usePassageSelection.js';

type Annotation = RichTextAnnotationDocument['annotations'][number];

export function RichTextAnnotationViewer({
  content,
  document,
}: {
  content: RichTextContent;
  document: RichTextAnnotationDocument;
}) {
  const answerId = useId();
  const triggerRef = useRef<HTMLElement | null>(null);
  const [active, setActive] = useState<Annotation>();
  const { answerRef, handlers } = usePassageSelection({
    content,
    active: !!active,
    close,
    openMark,
  });

  function openSaved(annotation: Annotation) {
    const invoker = answerRef.current?.ownerDocument.activeElement;
    if (!invoker?.closest('[data-passage-popover]')) {
      triggerRef.current = invoker instanceof HTMLElement ? invoker : null;
    }
    setActive(annotation);
  }

  function close(restoreFocus = false) {
    const selection = answerRef.current?.ownerDocument.getSelection();
    if (selection && answerRef.current?.contains(selection.anchorNode)) selection.removeAllRanges();
    setActive(undefined);
    if (restoreFocus) {
      const trigger = triggerRef.current;
      requestAnimationFrame(() => {
        const target =
          trigger?.isConnected && trigger !== answerRef.current?.ownerDocument.body
            ? trigger
            : answerRef.current;
        target?.focus({ preventScroll: true });
      });
    }
  }

  // Rendering an active passage may split text nodes. Rebuild the selection against the new DOM.
  useLayoutEffect(() => {
    const answer = answerRef.current;
    if (!answer || !active) return;
    showSelectedPassage(answer);
    answer.querySelector('[data-rich-active]')?.scrollIntoView({ block: 'center' });
  }, [active, answerRef]);

  function openMark(target: EventTarget | null) {
    const mark = target instanceof Element && target.closest<HTMLElement>('mark[data-rich-start]');
    if (!mark) return false;
    const offset = Number(mark.dataset.richStart);
    const matches = document.annotations.filter(
      (item) => item.start <= offset && offset < item.end,
    );
    const item = matches.find((item) => item.start === offset) ?? matches.at(0);
    if (!item) return false;
    openSaved(item);
    return true;
  }

  return (
    <div
      className="mathjax_ignore row gx-3 row-gap-3 m-0 px-2 pb-2 overflow-auto align-content-start"
      data-passage-surface
    >
      <section className={content.codeLanguage ? 'col-12' : 'col-lg-8'}>
        <h2 className="h6">Submitted answer</h2>
        <article
          ref={answerRef}
          tabIndex={-1}
          className="border text-break rounded p-3 overflow-auto"
          aria-label="Submitted answer"
          {...handlers}
        >
          <Answer content={content} document={document} prefix={answerId} activePassage={active} />
        </article>
        {active && (
          <PassagePopover
            answerRef={answerRef}
            anchor={active}
            comment={active.comment}
            codeSource={content.codeLanguage ? content.text : undefined}
            reference={active.rubricEvidence}
            onClose={() => close(true)}
          />
        )}
      </section>
      {!content.codeLanguage && (
        <aside className="col-lg-4" aria-label="Submission feedback">
          <FeedbackList
            document={document}
            prefix={answerId}
            activeId={active?.id}
            onSelect={openSaved}
          />
        </aside>
      )}
    </div>
  );
}
RichTextAnnotationViewer.displayName = 'RichTextAnnotationViewer';
