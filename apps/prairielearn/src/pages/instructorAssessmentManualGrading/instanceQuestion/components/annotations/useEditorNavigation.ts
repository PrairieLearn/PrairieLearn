import { parseAsString, useQueryStates } from 'nuqs';
import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react';

import {
  type FileAnnotationSummary,
  getAnnotationFileKey,
  usesPassageAnnotations,
} from '../../../../../lib/submission-files.js';

import type { EditorFile, OpenDraft, SubmissionFileEditorProps } from './types.js';

function editorKey({ kind }: Pick<EditorFile, 'kind'>) {
  return usesPassageAnnotations(kind) ? 'text' : 'documents';
}

const selectionParsers = {
  annotate: parseAsString,
  annotation_submission_id: parseAsString,
};

export function useEditorNavigation(
  props: SubmissionFileEditorProps | undefined,
  target: HTMLElement | null,
) {
  const submissionId = props?.submissionId;
  const [selection, setSelection] = useQueryStates(selectionParsers, { history: 'push' });
  const requestedFile =
    props && selection.annotation_submission_id === submissionId
      ? props.files.find((file) => file.fileName === selection.annotate)
      : undefined;
  // Keep the current file mounted until its draft is saved, including during Back and Forward.
  const [file, setFile] = useState(requestedFile);
  const [otherFile, setOtherFile] = useState<EditorFile>();
  const previousFileRef = useRef(file);
  const showContentTargetRef = useRef<string | null>(null);
  const textRef = useRef<OpenDraft>(null);
  const documentsRef = useRef<OpenDraft>(null);
  const draftRefs = { text: textRef, documents: documentsRef };
  const draftRef = file && draftRefs[editorKey(file)];
  const [openAt, setOpenAt] = useState<{ file: EditorFile; rubricItemId: string }>();
  const [reloads, setReloads] = useState({ text: 0, documents: 0 });
  const reload = useCallback((file: Pick<EditorFile, 'kind'>) => {
    const key = editorKey(file);
    setReloads((current) => ({ ...current, [key]: current[key] + 1 }));
  }, []);

  const selectFile = useCallback(
    (next: EditorFile | null, history: 'push' | 'replace' = 'push') => {
      void setSelection(
        {
          annotate: next?.fileName ?? null,
          annotation_submission_id: next ? submissionId : null,
        },
        { history },
      );
    },
    [setSelection, submissionId],
  );

  const restoreFileUrl = useEffectEvent(() => selectFile(file ?? null, 'replace'));
  // Browser Back and Forward can change the URL before the current draft finishes saving.
  useEffect(() => {
    if (requestedFile === file) return;
    let cancelled = false;
    async function changeFile() {
      try {
        await draftRef?.current?.save();
      } catch {
        if (cancelled) return;
        // oxlint-disable-next-line no-alert -- Leaving after a failed save can discard local edits.
        if (!window.confirm('Discard unsaved annotation changes and leave the editor?')) {
          showContentTargetRef.current = null;
          setOpenAt(undefined);
          restoreFileUrl();
          return;
        }
        // Only reset the discarded view. The other view may have its own edit history.
        if (file && requestedFile) reload(file);
      }
      if (!cancelled) {
        // Keep each view's target stable so that returning to it doesn't restart at the first file.
        if (!requestedFile) {
          setOtherFile(undefined);
        } else if (file && editorKey(file) !== editorKey(requestedFile)) {
          setOtherFile(file);
        }
        setOpenAt((target) => (target?.file === requestedFile ? target : undefined));
        setFile(requestedFile);
      }
    }
    void changeFile();
    return () => {
      cancelled = true;
    };
  }, [file, requestedFile, draftRef, reload]);

  const onLinkClick = useEffectEvent((event: MouseEvent) => {
    if (
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.altKey ||
      event.shiftKey ||
      !(event.target instanceof Element)
    ) {
      return;
    }
    const show = event.target.closest<HTMLElement>('[data-show-grading-content]')?.dataset
      .showGradingContent;
    if (file && show) {
      showContentTargetRef.current = show;
      selectFile(null);
      return;
    }

    const link = event.target.closest<HTMLAnchorElement>(
      '#submitted-files a[data-annotation-editor-link]',
    );
    if (event.defaultPrevented || !link?.dataset.annotationEditorLink) return;
    const next = props?.files.find(
      (item) => getAnnotationFileKey(item) === link.dataset.annotationEditorLink,
    );
    if (!next) return;
    event.preventDefault();
    selectFile(next);
  });
  // The submitted-files list and editor slot live in the server-rendered question column.
  useLayoutEffect(() => {
    if (!submissionId) return;
    document.addEventListener('click', onLinkClick);
    return () => document.removeEventListener('click', onLinkClick);
  }, [submissionId]);

  // Restore focus to the file link or the requested grading section when closing the editor.
  useLayoutEffect(() => {
    const content = document.getElementById('manual-grading-question-content');
    if (!target || !content) return;
    if (file) {
      const editor = target.querySelector<HTMLElement>(
        '.submission-file-annotation-editor:not([inert])',
      );
      editor?.querySelector('h2')?.focus({ preventScroll: usesPassageAnnotations(file.kind) });
      editor?.scrollIntoView({ block: 'nearest' });
    } else if (previousFileRef.current) {
      const target =
        showContentTargetRef.current && document.getElementById(showContentTargetRef.current);
      if (target) {
        target.scrollIntoView({ block: 'start' });
        target.querySelector<HTMLElement>('button, a, input')?.focus({ preventScroll: true });
      } else {
        content
          .querySelector<HTMLElement>(
            `[data-annotation-editor-link="${CSS.escape(getAnnotationFileKey(previousFileRef.current))}"]`,
          )
          ?.focus();
      }
      showContentTargetRef.current = null;
    }
    previousFileRef.current = file;
  }, [file, target]);

  return {
    file,
    otherFile,
    draftRef,
    draftRefFor: (file: Pick<EditorFile, 'kind'>) => draftRefs[editorKey(file)],
    viewKey: (file: EditorFile) => `${submissionId}:${editorKey(file)}:${reloads[editorKey(file)]}`,
    leaving: requestedFile !== file,
    initialRubricItemId: openAt && openAt.file === file ? openAt.rubricItemId : undefined,
    selectFile,
    reload,
    jumpToComment: (rubricItemId: string, summaries: FileAnnotationSummary[]) => {
      // Start with the selected file, then cycle in submission order.
      const linked = props?.files.filter((candidate) =>
        summaries.some(
          (summary) =>
            getAnnotationFileKey(summary) === getAnnotationFileKey(candidate) &&
            summary.referencedRubricItemIds?.includes(rubricItemId),
        ),
      );
      if (!linked?.length || draftRef?.current?.jumpToComment(rubricItemId, linked.length === 1)) {
        return;
      }
      const index = file ? linked.indexOf(file) : -1;
      const next = linked[(index + 1) % linked.length];
      setOpenAt({ file: next, rubricItemId });
      selectFile(next);
    },
  };
}
