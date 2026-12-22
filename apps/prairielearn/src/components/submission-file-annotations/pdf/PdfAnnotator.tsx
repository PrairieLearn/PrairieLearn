import { type RefObject, useEffect, useEffectEvent, useImperativeHandle, useState } from 'react';
import { createPortal } from 'react-dom';

import {
  type Annotation,
  type AnnotationDocument,
  getPageAnnotations,
  withPageAnnotations,
} from '../../../lib/submission-file-annotations/pdf.js';
import {
  type RubricItem,
  rubricEvidenceForItem,
} from '../../../lib/submission-file-annotations/rubric.js';
import { type OriginalFile } from '../DownloadOriginalFile.js';
import { IconButton } from '../Icon.js';
import { droppedRubricItem } from '../rubric-ui.js';

import { AnnotationActions } from './AnnotationActions.js';
import { AnnotationCanvas } from './AnnotationCanvas.js';
import { AnnotationToolbar } from './AnnotationToolbar.js';
import type { PdfViewProps } from './PdfFile.js';
import { PdfPages, usePdfWorkspace } from './PdfViewport.js';
import { TextComposer, type TextDraft } from './TextComposer.js';
import { createAnnotation, createComment, createTextHighlight } from './annotation-helpers.js';
import { fitComment, measuredNote, toggleCommentArrow } from './annotation-renderer.js';
import { type BrushSettings, TOOLS, type Tool, brushFor, strokeWidthFor } from './editor-tools.js';
import { displayedPages, imagePadding, rotateImage } from './image-rotation.js';
import { type PagePoint, SIDE_MARGIN } from './page-layout.js';
import type { PdfTextSelection } from './text-selection.js';
import { useAnnotationHistory } from './useAnnotationHistory.js';

export interface PdfEditorHandle {
  replaceDocument: (document: AnnotationDocument) => void;
  clearAnnotations: () => void;
  jumpToAnnotation: (id: string) => void;
}

export interface PdfEditingProps {
  originalFile: OriginalFile;
  isImage: boolean;
  editorRef: RefObject<PdfEditorHandle | null>;
  userId: string;
  rubric?: RubricItem[];
  enableSingleKeyShortcuts: boolean;
  onChange: (document: AnnotationDocument) => void;
  onPendingInputChange: (pending: boolean) => void;
}

export function PdfAnnotator({
  loaded,
  initial,
  originalFile,
  isImage,
  editorRef,
  onChange,
  onPendingInputChange,
  userId,
  rubric,
  enableSingleKeyShortcuts,
}: PdfEditingProps & PdfViewProps) {
  const history = useAnnotationHistory(initial, onChange);
  const { document: doc, commit } = history;
  const {
    current,
    setCurrent,
    pendingFileName,
    cancelGestureRef,
    tool,
    setTool,
    brush,
    setBrush,
    toolbar,
    clearMenu,
  } = usePdfWorkspace();
  const { fileName } = originalFile;
  const active = current.fileName === fileName;
  const visiblePage = active ? current.page : 1;
  const [selectionPage, setSelectionPage] = useState(1);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [draft, setDraftState] = useState<TextDraft>();
  const pinnedPage = draft?.page ?? (selectedIds.length ? selectionPage : undefined);
  const page = pinnedPage ?? visiblePage;
  const [status, setStatus] = useState('');
  const [jumpToAnnotation, setJump] = useState<{ id: string }>();
  const pages = displayedPages(loaded.pages, doc.imageRotation);
  const geometry = pages[page - 1];
  const padding = isImage ? imagePadding(doc, geometry.height) : { top: 0, bottom: 0 };
  const annotations = getPageAnnotations(doc, page);
  const selected = annotations.filter((annotation) => selectedIds.includes(annotation.id));

  function setDraft(next: TextDraft | undefined) {
    setDraftState(next);
    if (Boolean(draft) !== Boolean(next)) onPendingInputChange(Boolean(next));
  }
  function updatePage(edit: Annotation[] | ((marks: Annotation[]) => Annotation[]), target = page) {
    commit((current) => {
      const marks = typeof edit === 'function' ? edit(getPageAnnotations(current, target)) : edit;
      return withPageAnnotations(current, target, marks);
    });
  }
  function add(annotation: Annotation, target = page) {
    updatePage((marks) => [...marks, annotation], target);
  }
  function change(annotation: Annotation) {
    updatePage((marks) => marks.map((mark) => (mark.id === annotation.id ? annotation : mark)));
  }
  function changeSelection(ids: string[], target = page) {
    setSelectionPage(target);
    setSelectedIds(ids);
    if (ids.length !== 1) return;
    const annotation = getPageAnnotations(doc, target).find((item) => item.id === ids[0]);
    if (annotation) setBrush(brushFor(annotation));
  }
  useImperativeHandle(editorRef, () => ({
    replaceDocument(document) {
      setSelectedIds([]);
      commit(document);
    },
    clearAnnotations() {
      setSelectedIds([]);
      setStatus('');
      commit((current) => ({ ...current, annotations: {} }));
    },
    jumpToAnnotation(id) {
      for (const [number, marks] of Object.entries(doc.annotations)) {
        if (!marks.some((mark) => mark.id === id)) continue;
        setCurrent({ fileName, page: Number(number) });
        setTool('select');
        changeSelection([id], Number(number));
        setJump({ id });
        break;
      }
    },
  }));

  if (selectedIds.length && (!active || selectionPage !== visiblePage)) setSelectedIds([]);

  function changeTool(next: Tool) {
    setTool(next);
    setSelectedIds([]);
  }
  function cancelDraft() {
    setDraft(undefined);
  }
  function stepHistory(direction: 'undo' | 'redo') {
    history[direction]();
    setSelectedIds([]);
    setStatus('');
  }
  function removeSelected() {
    updatePage(annotations.filter((annotation) => !selectedIds.includes(annotation.id)));
    setSelectedIds([]);
  }
  function commitBrush(patch: Partial<BrushSettings>) {
    setBrush(patch);
    if (patch.color && tool === 'emoji') changeTool('pen');
    if (!selectedIds.length) return;
    const next = annotations.map((annotation) => {
      if (!selectedIds.includes(annotation.id)) return annotation;
      let updated = annotation;
      if (patch.color !== undefined && patch.color !== annotation.color) {
        updated = { ...updated, color: patch.color };
      }
      if (patch.strokeWidth !== undefined) {
        const width = strokeWidthFor(annotation.kind, patch.strokeWidth);
        if (width !== annotation.strokeWidth) updated = { ...updated, strokeWidth: width };
      }
      if (
        patch.fontSize !== undefined &&
        patch.fontSize !== annotation.fontSize &&
        ['text', 'emoji', 'comment'].includes(annotation.kind)
      ) {
        updated = fitComment({ ...updated, fontSize: patch.fontSize }, geometry);
      }
      return updated;
    });
    if (next.some((annotation, index) => annotation !== annotations[index])) updatePage(next);
  }

  function rotatePhoto() {
    setSelectedIds([]);
    commit((current) => {
      const marks = getPageAnnotations(current, 1).map(measuredNote);
      return rotateImage(withPageAnnotations(current, 1, marks));
    });
  }
  function clearAnnotations(scope: 'page' | 'all') {
    const { annotated } = clearMenu;
    const target =
      scope === 'page'
        ? `page ${visiblePage} of ${fileName}`
        : annotated.length > 1
          ? `all pages of ${annotated.length} files`
          : annotated[0].fileName;
    const undo =
      scope === 'all' && (annotated.length > 1 || annotated[0].fileName !== fileName)
        ? 'Use Undo in each affected file to restore its annotations.'
        : 'Use Undo to restore them.';
    if (
      // oxlint-disable-next-line no-alert
      !window.confirm(`Clear annotations from ${target}? ${undo}`)
    ) {
      return;
    }
    if (scope === 'page') {
      setSelectedIds([]);
      updatePage([], visiblePage);
    } else {
      for (const section of annotated) section.clearAnnotations!();
    }
    setStatus(`Annotations cleared from ${target}. ${undo}`);
  }
  function editAnnotation(annotation: Annotation, target = page) {
    setDraft({
      page: target,
      id: annotation.id,
      x: annotation.x,
      y: annotation.y,
      text: annotation.kind === 'text-highlight' ? '' : annotation.text,
      rubricEvidence: annotation.rubricEvidence,
      kind: annotation.kind === 'text' ? 'text' : 'comment',
      action: annotation.kind === 'text-highlight' ? 'add' : 'edit',
    });
  }
  function requestText(point: PagePoint, target: number, arrowTip?: PagePoint) {
    setDraft({
      page: target,
      ...point,
      arrowTip,
      text: '',
      kind: arrowTip ? 'comment' : 'text',
      action: 'add',
    });
  }
  function selectText(selection: PdfTextSelection, target: number) {
    const highlight = createTextHighlight(selection, brush);
    if (tool === 'highlighter') {
      add(highlight, target);
      setSelectionPage(target);
      setSelectedIds([highlight.id]);
    } else if (tool === 'text') {
      setSelectedIds([]);
      setDraft({
        page: target,
        x: highlight.x,
        y: highlight.y,
        text: '',
        kind: 'comment',
        action: 'add',
        selection: { ...highlight, color: '#f5ce32' },
      });
    }
  }
  function dropFeedback(point: PagePoint, target: number, transfer: DataTransfer) {
    const item = droppedRubricItem(transfer, rubric);
    if (item && draft) {
      setDraft({
        ...draft,
        rubricEvidence: rubricEvidenceForItem(item),
        kind: draft.id ? draft.kind : 'comment',
      });
    } else if (item) {
      setCurrent({ fileName, page: target });
      add(createComment(point, '', brush, pages[target - 1], rubricEvidenceForItem(item)), target);
    } else {
      setStatus('This rubric item is unavailable for this question.');
    }
  }
  const keydown = useEffectEvent((event: KeyboardEvent) => {
    if (
      event.defaultPrevented ||
      !(event.target instanceof HTMLElement) ||
      event.target.closest('input,textarea,select,[contenteditable="true"]')
    ) {
      return;
    }
    const key = event.key.toLowerCase(),
      modifier = event.metaKey || event.ctrlKey;
    if (key === 'escape') {
      cancelGestureRef.current?.();
      cancelDraft();
      changeSelection([]);
      return;
    }
    if (draft) return;
    if (modifier && key === 'a' && tool === 'select') {
      event.preventDefault();
      changeSelection(annotations.map((a) => a.id));
      return;
    }
    if (modifier && (key === 'z' || key === 'y')) {
      event.preventDefault();
      stepHistory(key === 'y' || event.shiftKey ? 'redo' : 'undo');
      return;
    }
    if (modifier || event.altKey) return;
    if ((key === 'delete' || key === 'backspace') && selectedIds.length) {
      event.preventDefault();
      removeSelected();
      return;
    }
    if (!enableSingleKeyShortcuts) return;
    const next = TOOLS.find((item) => item.shortcut.toLowerCase() === key);
    if (next) changeTool(next.id);
  });
  const handlesKeys = pendingFileName ? pendingFileName === fileName : active;
  // Only one file should respond to a shortcut, even if a note is still open above the viewport.
  useEffect(() => {
    if (!handlesKeys) return;
    const editor = toolbar?.closest<HTMLElement>('.submission-file-annotation-editor');
    editor?.addEventListener('keydown', keydown);
    return () => editor?.removeEventListener('keydown', keydown);
  }, [handlesKeys, toolbar]);

  function saveDraft(value: string) {
    const text = value.trim();
    if (!draft || (!text && !draft.rubricEvidence)) return;
    const { rubricEvidence } = draft;
    if (draft.id) {
      const annotation = annotations.find((item) => item.id === draft.id);
      if (annotation?.kind === 'text-highlight') {
        const { id, rotation, scaleX, scaleY } = annotation;
        const comment = createComment(annotation, text, brush, geometry, rubricEvidence);
        change({ ...comment, id, rotation, scaleX, scaleY });
      } else if (annotation) {
        change(fitComment({ ...measuredNote(annotation), text, rubricEvidence }, geometry));
      }
    } else if (draft.kind === 'comment') {
      add(createComment(draft.selection ?? draft, text, brush, geometry, rubricEvidence));
    } else {
      const annotation = createAnnotation('text', draft, brush);
      annotation.width = 240;
      annotation.x = Math.max(
        -SIDE_MARGIN + 8,
        Math.min(annotation.x, geometry.width + SIDE_MARGIN - annotation.width - 8),
      );
      add(fitComment({ ...annotation, text, rubricEvidence }, geometry));
    }
    setDraft(undefined);
  }
  const actions = {
    add,
    changeSelection,
    dropFeedback,
    editAnnotation,
    requestText,
    selectText,
    updatePage,
  };
  return (
    <>
      {active &&
        toolbar &&
        createPortal(
          <AnnotationToolbar
            originalFile={originalFile}
            document={doc}
            annotation={selected.length === 1 ? selected[0] : undefined}
            userId={userId}
            onBrushCommit={commitBrush}
            onToolChange={changeTool}
            onUndo={history.canUndo ? () => stepHistory('undo') : undefined}
            onRedo={history.canRedo ? () => stepHistory('redo') : undefined}
            onClear={clearAnnotations}
            onRotate={isImage ? rotatePhoto : undefined}
          >
            <AnnotationActions
              rubric={rubric}
              selected={draft ? [] : selected}
              onLinkEvidence={(mark, rubricEvidence) => change({ ...mark, rubricEvidence })}
              onDelete={removeSelected}
              onEdit={editAnnotation}
              onToggleArrow={(mark) => change(toggleCommentArrow(mark, geometry))}
            />
          </AnnotationToolbar>,
          toolbar,
        )}
      <PdfPages pages={pages} padding={padding} pinnedPage={pinnedPage}>
        {(number, scale) => (
          <AnnotationCanvas
            pdf={loaded.pdf}
            geometry={pages[number - 1]}
            imageRotation={doc.imageRotation}
            padding={padding}
            isImage={isImage}
            scale={scale}
            jumpToAnnotation={
              number === selectionPage && selectedIds.includes(jumpToAnnotation?.id ?? '')
                ? jumpToAnnotation
                : undefined
            }
            page={number}
            annotations={getPageAnnotations(doc, number)}
            selectedIds={selectionPage === number ? selectedIds : []}
            draft={draft?.page === number ? draft : undefined}
            actions={actions}
          >
            {draft?.page === number && (
              <TextComposer
                draft={draft}
                comments={Object.values(doc.annotations).flatMap((marks) =>
                  marks
                    .filter((mark) => mark.kind === 'text' || mark.kind === 'comment')
                    .map((mark) => mark.text),
                )}
                rubric={rubric}
                onChange={setDraft}
                onSave={saveDraft}
                onCancel={cancelDraft}
              />
            )}
          </AnnotationCanvas>
        )}
      </PdfPages>
      {active && status && (
        <div
          className="status-message position-fixed start-50 translate-middle-x d-flex align-items-center gap-3 bg-body text-body rounded shadow small"
          role="status"
        >
          <span>{status}</span>
          <IconButton icon="x-lg" label="Dismiss notification" onClick={() => setStatus('')} />
        </div>
      )}
    </>
  );
}
