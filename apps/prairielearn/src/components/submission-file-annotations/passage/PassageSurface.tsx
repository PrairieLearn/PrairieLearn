import clsx from 'clsx';
import { isEqual } from 'es-toolkit';
import {
  type DragEvent,
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';

import {
  MAX_RICH_TEXT_ANNOTATIONS,
  MAX_RICH_TEXT_QUOTE,
  type RichTextAnnotationDocument,
  type RichTextContent,
  type TextAnchor,
} from '../../../lib/submission-file-annotations/passage.js';
import {
  type RubricEvidence,
  type RubricItem,
  rubricEvidenceForItem,
} from '../../../lib/submission-file-annotations/rubric.js';
import { CommentSuggestions } from '../CommentSuggestions.js';
import type { OriginalFile } from '../DownloadOriginalFile.js';
import { Icon } from '../Icon.js';
import { RUBRIC_ITEM_MIME_TYPE, droppedRubricItem } from '../rubric-ui.js';

import { Answer } from './Answer.js';
import { FeedbackList } from './FeedbackList.js';
import { PassagePopover } from './PassagePopover.js';
import { type FindAction, PassageSearch } from './PassageSearch.js';
import { findPassage, readSelectedPassage, showSelectedPassage } from './selection.js';
import { usePassageSelection } from './usePassageSelection.js';

interface PresentationProps {
  content: RichTextContent;
  document: RichTextAnnotationDocument;
}
interface EditingProps {
  highlightColor?: string;
  originalFile: OriginalFile & { label: string };
  onChange: (doc: RichTextAnnotationDocument) => void;
  onPendingInputChange: (pending: boolean) => void;
  rubric?: RubricItem[] | null;
  jumpToAnnotation?: { id: string };
}
type Annotation = RichTextAnnotationDocument['annotations'][number];
interface ActivePassage {
  anchor: TextAnchor;
  original?: Annotation;
  reveal: boolean;
  backward?: boolean;
  preview?: boolean;
  focusOnOpen?: boolean;
  overlapping?: Annotation[];
}

function samePassage(left: TextAnchor, right: TextAnchor) {
  return left.start === right.start && left.end === right.end;
}

function PassageSurface({
  content,
  document,
  editing,
}: PresentationProps & { editing?: EditingProps }) {
  const highlightColor = editing?.highlightColor;
  const answerId = useId();
  const triggerRef = useRef<HTMLElement | null>(null);
  const [draft, setDraft] = useState<{
    passage: ActivePassage;
    comment: string;
    reference?: RubricEvidence;
  }>();
  const opened = draft?.passage;
  const comment = draft?.comment ?? '';
  const draftReference = draft?.reference;
  const [status, setStatus] = useState('');
  const original = opened?.original;
  const saved = original && document.annotations.find((item) => item.id === original.id);
  const removed = Boolean(original && !saved);
  const pending = Boolean(
    editing &&
    opened &&
    (comment.trim() !== (original?.comment ?? '') ||
      !isEqual(draftReference, original?.rubricEvidence)),
  );
  // If the grading panel deletes the open annotation, only retain unfinished edits.
  const active = removed && !pending ? null : opened;
  const reference =
    removed && isEqual(draftReference, original?.rubricEvidence) ? undefined : draftReference;
  const { answerRef, handlers } = usePassageSelection({
    content,
    active: !!active,
    pending,
    highlighting: !!highlightColor,
    onSelect: editing ? applyTool : undefined,
    canChangePassage,
    close,
    openMark,
    openById,
  });
  const onPendingInputChange = editing?.onPendingInputChange;
  const atLimit = document.annotations.length >= MAX_RICH_TEXT_ANNOTATIONS;
  // An unfinished comment keeps its file mounted and prevents navigation or grading.
  useEffect(() => {
    onPendingInputChange?.(pending);
  }, [onPendingInputChange, pending]);

  function canChangePassage() {
    if (pending) {
      if (answerRef.current && active) {
        showSelectedPassage(answerRef.current, active.backward);
      }
      setStatus('Save or discard the open comment before selecting another passage.');
      return false;
    }
    return true;
  }

  function open(
    anchor: TextAnchor,
    existing: Annotation | undefined,
    options: Omit<ActivePassage, 'anchor' | 'original'>,
  ) {
    if (!canChangePassage()) return;
    const invoker = answerRef.current?.ownerDocument.activeElement;
    if (!invoker?.closest('[data-passage-popover]')) {
      triggerRef.current = invoker instanceof HTMLElement ? invoker : null;
    }
    // The popover lives outside the answer. Focus its source first so keyboard rubric
    // jumps dismiss a previous answer's popover before opening the next one.
    if (editing && options.focusOnOpen) answerRef.current?.focus({ preventScroll: true });
    setDraft({
      passage: { anchor, original: existing, ...options },
      comment: existing?.comment ?? '',
      reference: existing?.rubricEvidence,
    });
    setStatus('');
  }

  function close(restoreFocus = false) {
    const selection = answerRef.current?.ownerDocument.getSelection();
    if (selection && answerRef.current?.contains(selection.anchorNode)) selection.removeAllRanges();
    setDraft(undefined);
    setStatus('');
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

  function dismiss() {
    if (pending) {
      // oxlint-disable-next-line no-alert -- Keep an unfinished comment until the grader explicitly discards it.
      if (!window.confirm('Discard the unfinished changes to this comment?')) return;
    }
    close(true);
  }

  // Rendering the active mark can split text nodes. Rebuild the native Range against the
  // committed DOM, including the original direction for a backward keyboard selection.
  useLayoutEffect(() => {
    const answer = answerRef.current;
    if (!answer) return;
    if (!active) {
      const selection = answer.ownerDocument.getSelection();
      if (removed && answer.contains(selection?.anchorNode ?? null)) selection?.removeAllRanges();
      return;
    }
    // Live search marks the result without moving the caret out of the search field.
    if (!active.preview) showSelectedPassage(answer, active.backward);
    if (active.reveal) {
      answer.querySelector('[data-rich-active]')?.scrollIntoView({
        block: active.preview ? 'nearest' : 'center',
      });
    }
  }, [active, answerRef, removed]);

  const jumpToAnnotation = editing?.jumpToAnnotation;
  function openById(id: string) {
    const item = document.annotations.find((annotation) => annotation.id === id);
    if (item) openSaved(item);
    else setStatus('This annotation is no longer available.');
  }
  const jump = useEffectEvent(openById);
  useEffect(() => {
    if (!jumpToAnnotation) return;
    // A jump may mount a different file. Let the page focus its editor before focusing the comment.
    const frame = requestAnimationFrame(() => jump(jumpToAnnotation.id));
    return () => cancelAnimationFrame(frame);
  }, [jumpToAnnotation]);

  function applyTool(passage: TextAnchor | null, backward = false) {
    if (!passage) {
      if (!pending) close();
      setStatus(`Select nonblank text up to ${MAX_RICH_TEXT_QUOTE.toLocaleString()} characters.`);
      return;
    }
    const existing = document.annotations.find((item) => samePassage(item, passage));
    if (highlightColor) {
      if (!canChangePassage()) return;
      commit({
        ...(existing ?? { ...passage, id: crypto.randomUUID(), comment: '' }),
        highlightColor,
      });
      return;
    }
    if (active && !active.preview && samePassage(active.anchor, passage)) return;
    open(passage, existing, { reveal: false, backward });
  }

  function savedMarkAt(target: EventTarget | null) {
    const mark = target instanceof Element && target.closest<HTMLElement>('mark[data-rich-start]');
    if (!mark) return;
    const offset = Number(mark.dataset.richStart);
    const matches = document.annotations.filter(
      (item) => item.start <= offset && offset < item.end,
    );
    const item = matches.find((item) => item.start === offset) ?? matches.at(0);
    return item ? { item, overlapping: matches.length > 1 ? matches : undefined } : undefined;
  }

  function openMark(target: EventTarget | null) {
    if (active?.preview && target instanceof Element && target.closest('[data-rich-active]')) {
      applyTool(active.anchor);
      return true;
    }
    const mark = savedMarkAt(target);
    if (!mark) return false;
    openSaved(mark.item, editing && mark.overlapping);
    return true;
  }

  function find(query: string, action: FindAction) {
    if (!query.trim()) {
      if (active?.preview && !pending) close();
      return true;
    }
    const found = findPassage(content, query, action === 'next' ? active?.anchor : undefined);
    if (!found) {
      if (active && !pending) close();
      return false;
    }
    open(
      found,
      document.annotations.find((item) => samePassage(item, found)),
      { reveal: true, preview: action === 'preview' || Boolean(highlightColor) },
    );
    return true;
  }

  function commit(...changes: Annotation[]) {
    if (!editing) return;
    const annotations = new Map(
      document.annotations.map((annotation) => [annotation.id, annotation]),
    );
    for (const change of changes) annotations.set(change.id, change);
    if (annotations.size > MAX_RICH_TEXT_ANNOTATIONS) {
      setStatus('Annotation limit reached.');
      return;
    }
    editing.onChange({ ...document, annotations: [...annotations.values()] });
    close(Boolean(active));
    setStatus(
      annotations.size > document.annotations.length ? 'Annotation added.' : 'Annotation updated.',
    );
  }

  function draftAnnotation(anchor: TextAnchor, text: string): Annotation {
    return {
      ...anchor,
      id: saved?.id ?? crypto.randomUUID(),
      highlightColor: saved?.highlightColor,
      comment: text.trim(),
      rubricEvidence: reference,
    };
  }

  function save(text: string) {
    if (active) commit(draftAnnotation(active.anchor, text));
  }

  function rubricDrop(event: DragEvent<HTMLDivElement>) {
    if (!editing || !event.dataTransfer.types.includes(RUBRIC_ITEM_MIME_TYPE)) return;
    const target = event.target;
    const answer = answerRef.current;
    if (!(target instanceof Element) || !answer) return;
    const popover = target.closest('[data-passage-popover]');
    if (!popover && !answer.contains(target)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
    if (event.type === 'dragover') return;
    const item = droppedRubricItem(event.dataTransfer, editing.rubric);
    if (!item) {
      setStatus('This rubric item is unavailable for this question.');
      return;
    }
    const onActive = active && (popover || target.closest('[data-rich-active]'));
    const mark = onActive ? saved : savedMarkAt(target)?.item;
    let anchor = onActive ? active.anchor : mark;
    if (!anchor) {
      const block = content.codeLanguage
        ? target.closest('.annotation-code-line')
        : target.closest('p, li, td, th, caption, blockquote, pre, h1, h2, h3, h4, h5, h6, div');
      const passage = block && answer.contains(block) ? block : target.closest('[data-rich-start]');
      if (passage) {
        const range = answer.ownerDocument.createRange();
        range.selectNodeContents(passage);
        anchor = readSelectedPassage(answer, content, range) ?? undefined;
      }
    }
    if (!anchor) {
      setStatus('Drop the rubric item onto nonblank text or select a shorter passage first.');
      return;
    }
    const same = active && samePassage(anchor, active.anchor);
    if (!same && !canChangePassage()) return;
    const atPassage = document.annotations.filter((annotation) => samePassage(annotation, anchor));
    const linked = atPassage.find(
      (annotation) => annotation.rubricEvidence?.rubricItemId === item.id,
    );
    const previous = same ? draftAnnotation(anchor, comment) : (mark ?? linked ?? atPassage.at(0));
    const evidence = rubricEvidenceForItem(item);
    if (previous?.rubricEvidence && previous.rubricEvidence.rubricItemId !== item.id) {
      // Each annotation has one rubric reference. Keep the existing link and any edits to its note.
      commit(
        previous,
        linked ?? { ...anchor, id: crypto.randomUUID(), comment: '', rubricEvidence: evidence },
      );
    } else {
      commit({
        ...anchor,
        id: previous?.id ?? crypto.randomUUID(),
        comment: previous?.comment ?? '',
        highlightColor: previous?.highlightColor,
        rubricEvidence: evidence,
      });
    }
  }

  function openSaved(annotation: Annotation, overlapping?: Annotation[]) {
    open(annotation, annotation, { reveal: true, focusOnOpen: true, overlapping });
  }

  return (
    <div
      className={clsx(
        'mathjax_ignore',
        !editing && 'row gx-3 row-gap-3 m-0 px-2 pb-2 overflow-auto align-content-start',
      )}
      data-passage-surface
      onDragOver={rubricDrop}
      onDrop={rubricDrop}
    >
      <section className={editing || content.codeLanguage ? 'col-12' : 'col-lg-8'}>
        {editing ? (
          <header
            className="position-sticky top-0 z-1 d-flex flex-wrap align-items-center gap-2 bg-body-tertiary border rounded-top px-3 py-2"
            data-passage-trigger
          >
            <h3 className="h6 mb-0 me-auto text-break">
              <Icon
                name={content.codeLanguage ? 'file-earmark-code' : 'file-earmark-text'}
                className="me-2"
              />
              {editing.originalFile.label}
            </h3>
            <div className="w-100" style={{ maxWidth: '24rem' }}>
              <PassageSearch
                originalFile={editing.originalFile}
                placeholder={content.codeLanguage ? 'Find in file...' : 'Find a passage by text'}
                onFind={find}
              />
            </div>
          </header>
        ) : (
          <h2 className="h6">Submitted answer</h2>
        )}
        <article
          ref={answerRef}
          tabIndex={-1}
          className={clsx(
            'border text-break',
            editing ? 'border-top-0 rounded-bottom' : 'rounded',
            editing && content.codeLanguage ? 'p-0' : 'p-3 overflow-auto',
          )}
          aria-label={editing?.originalFile.label ?? 'Submitted answer'}
          {...handlers}
        >
          <Answer
            content={content}
            document={document}
            prefix={answerId}
            activePassage={active?.anchor}
            searchPreview={active?.preview}
            interactive={Boolean(editing)}
            highlighting={Boolean(highlightColor)}
          />
        </article>
        {active && !active.preview && (
          <PassagePopover
            answerRef={answerRef}
            anchor={active.anchor}
            comment={comment}
            codeSource={content.codeLanguage ? content.text : undefined}
            reference={reference}
            focusOnOpen={active.focusOnOpen}
            passagePicker={
              saved &&
              active.overlapping && (
                <label className="d-block small mb-2">
                  Overlapping annotations
                  <select
                    className="form-select form-select-sm mt-1"
                    value={saved.id}
                    disabled={pending}
                    onChange={(event) => {
                      const item = active.overlapping?.find(
                        (item) => item.id === event.target.value,
                      );
                      if (item) openSaved(item, active.overlapping);
                    }}
                  >
                    {active.overlapping.map((item) => (
                      <option key={item.id} value={item.id}>
                        {[item.quote, item.comment || item.rubricEvidence?.description]
                          .filter(Boolean)
                          .join(' — ')}
                      </option>
                    ))}
                  </select>
                </label>
              )
            }
            editing={
              editing
                ? {
                    onChange: (comment) => setDraft((draft) => draft && { ...draft, comment }),
                    onSave: () => save(comment),
                    canSave: saved ? pending : !atLimit,
                    onRemove: saved
                      ? () => {
                          editing.onChange({
                            ...document,
                            annotations: document.annotations.filter(
                              (item) => item.id !== saved.id,
                            ),
                          });
                          close(true);
                          setStatus('Annotation removed.');
                        }
                      : undefined,
                  }
                : undefined
            }
            onClose={dismiss}
          >
            {editing && (saved || !atLimit) && (
              <CommentSuggestions
                key={`${active.anchor.start}-${active.anchor.end}`}
                text={comment}
                inlineCode={!!content.codeLanguage}
                reuse={
                  content.codeLanguage
                    ? undefined
                    : {
                        comments: document.annotations.map((annotation) => annotation.comment),
                        onChoose: save,
                      }
                }
                rubric={editing.rubric ?? undefined}
                reference={reference}
                onReferenceChange={(reference) =>
                  setDraft((draft) => draft && { ...draft, reference })
                }
              />
            )}
          </PassagePopover>
        )}
        <div className="small text-body-secondary mt-2" role="status">
          {status ||
            (removed &&
              pending &&
              'The original annotation was removed. Save your edits to add a new annotation.') ||
            (editing && atLimit && 'Annotation limit reached.')}
        </div>
      </section>
      {!editing && !content.codeLanguage && (
        <aside className="col-lg-4" aria-label="Submission feedback">
          <FeedbackList
            document={document}
            prefix={answerId}
            activeId={saved?.id}
            onSelect={openSaved}
          />
        </aside>
      )}
    </div>
  );
}

export function PassageEditor({ content, document, ...editing }: PresentationProps & EditingProps) {
  return <PassageSurface content={content} document={document} editing={editing} />;
}

export function RichTextAnnotationViewer(props: PresentationProps) {
  return <PassageSurface {...props} />;
}
RichTextAnnotationViewer.displayName = 'RichTextAnnotationViewer';
