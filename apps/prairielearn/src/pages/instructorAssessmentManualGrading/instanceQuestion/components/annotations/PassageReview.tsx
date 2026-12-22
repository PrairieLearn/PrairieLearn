import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import ListGroup from 'react-bootstrap/ListGroup';

import { ClearAnnotationsButton } from '../../../../../components/submission-file-annotations/ClearAnnotationsButton.js';
import { HistoryButtons } from '../../../../../components/submission-file-annotations/HistoryButtons.js';
import { SidebarToggle } from '../../../../../components/submission-file-annotations/SidebarToggle.js';
import { observeVisibleChildren } from '../../../../../components/submission-file-annotations/observe-visible-children.js';
import {
  DEFAULT_PASSAGE_TOOLS,
  PassageToolbar,
} from '../../../../../components/submission-file-annotations/passage/PassageToolbar.js';
import { getAnnotationFileKey } from '../../../../../lib/submission-files.js';

import { EditorHeader, useEditorGroups } from './EditorHeader.js';
import { FileDraft } from './FileDraft.js';
import type { EditorFile, EditorViewProps } from './types.js';
import { useReviewFiles } from './useReviewFiles.js';

function usePassageViewport(count: number, selected: number) {
  const scrollPaneRef = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(() => new Set([selected]));

  useEffect(() => {
    const pane = scrollPaneRef.current!;
    const stop = observeVisibleChildren(pane, setVisible);
    // Keep the last rendered height so replacing the answer with a filename doesn't
    // move later files, even after a resize or a new inline comment.
    const resize = new ResizeObserver((entries) => {
      for (const { target, borderBoxSize } of entries) {
        if (target instanceof HTMLElement && target.querySelector('.annotation-document-pane')) {
          target.style.setProperty('--passage-file-height', `${borderBoxSize[0].blockSize}px`);
        }
      }
    });
    for (const section of pane.children) resize.observe(section);
    return () => {
      stop();
      resize.disconnect();
    };
  }, [count]);

  const nearby = new Set([selected, ...visible]);
  for (const index of visible) {
    if (index > 0) nearby.add(index - 1);
    if (index + 1 < count) nearby.add(index + 1);
  }
  return { scrollPaneRef, nearby, visible };
}

function PassageSidebar({
  files,
  current,
  onJump,
}: {
  files: EditorFile[];
  current: EditorFile;
  onJump: (file: EditorFile) => void;
}) {
  const listRef = useRef<HTMLElement>(null);

  // Follow the file in view without scrolling the grading page.
  useLayoutEffect(() => {
    const list = listRef.current!;
    const item = list.querySelector<HTMLElement>('[aria-current]')!;
    const top = item.offsetTop;
    const bottom = top + item.offsetHeight;
    if (top < list.scrollTop) {
      list.scrollTop = top;
    } else if (bottom > list.scrollTop + list.clientHeight) {
      list.scrollTop = bottom - list.clientHeight;
    }
  }, [current]);

  return (
    <ListGroup
      ref={listRef}
      as="nav"
      variant="flush"
      aria-label="Text"
      className="annotation-passage-sidebar position-relative overflow-auto border rounded"
    >
      {files.map((file) => (
        <ListGroup.Item
          key={file.fileName}
          as="button"
          type="button"
          aria-current={current === file ? 'location' : undefined}
          className="text-start text-break px-2 py-2"
          action
          onClick={() => onJump(file)}
        >
          {file.fileName}
        </ListGroup.Item>
      ))}
    </ListGroup>
  );
}

export function PassageReview(props: EditorViewProps) {
  const { file } = props;
  const [tools, setTools] = useState(DEFAULT_PASSAGE_TOOLS);
  const { groups, current: group } = useEditorGroups(props);
  const passages = group.files;
  const hasMultipleFiles = passages.length > 1;
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [focused, setFocused] = useState<number>();
  const [jump, setJump] = useState<{ from: EditorFile; index: number }>();
  if (jump && jump.from !== file) setJump(undefined);
  const selected = passages.indexOf(file);
  const index = jump?.index ?? selected;
  const { scrollPaneRef, nearby, visible } = usePassageViewport(passages.length, selected);
  const [historyTarget, setHistoryTarget] = useState<HTMLDivElement | null>(null);
  // Several short files can share the viewport. Follow the one the grader is working on.
  const [activeIndex, setActiveIndex] = useState(selected);
  const current = visible.has(activeIndex)
    ? activeIndex
    : visible.size
      ? Math.min(...visible)
      : index;
  const target = jump ?? file;
  const openedAtRef = useRef<{ target: typeof target; offset: number }>(undefined);
  const { pendingFile, queries, draftProps, clearMenu } = useReviewFiles(props, passages, nearby);
  const loadingPrevious = index > 0 && queries[index - 1].isPending;

  // Jump immediately, then correct for the preceding file growing as it loads.
  // Leave the grader where they are if they already scrolled in either layout.
  useLayoutEffect(() => {
    const pane = scrollPaneRef.current!;
    const offset = () => pane.getBoundingClientRect().top - pane.scrollTop;
    if (openedAtRef.current?.target === target && openedAtRef.current.offset !== offset()) return;
    const section = pane.children[index];
    // Keep the toolbar and the file list in view when the grading controls are stacked.
    if (!jump) {
      pane.closest('.submission-file-annotation-editor')?.scrollIntoView({ block: 'nearest' });
    }
    pane.scrollTop += section.getBoundingClientRect().top - pane.getBoundingClientRect().top;
    openedAtRef.current = { target, offset: offset() };
  }, [target, index, jump, loadingPrevious, scrollPaneRef]);

  const pane = (
    <div ref={scrollPaneRef} className="annotation-passage-files overflow-auto">
      {passages.map((candidate, i) => {
        const key = getAnnotationFileKey(candidate);
        const show = nearby.has(i) || pendingFile === candidate || focused === i;
        return (
          <section
            key={key}
            aria-label={candidate.fileName}
            inert={!!pendingFile && pendingFile !== candidate}
            onPointerDownCapture={() => setActiveIndex(i)}
            onDropCapture={() => setActiveIndex(i)}
            onFocusCapture={() => {
              setActiveIndex(i);
              setFocused(i);
            }}
            onBlurCapture={() => setFocused(undefined)}
          >
            <FileDraft
              {...props}
              {...draftProps(i)}
              offscreen={!show}
              historyTarget={i === current && !pendingFile ? historyTarget : null}
              highlightColor={tools.tool === 'highlight' ? tools.highlightColor : undefined}
            />
          </section>
        );
      })}
    </div>
  );

  const sidebarToggle = hasMultipleFiles && (
    <SidebarToggle
      name="text"
      expanded={sidebarOpen}
      onToggle={() => setSidebarOpen((open) => !open)}
    />
  );

  return (
    <>
      <EditorHeader
        title="Annotate files"
        groups={groups}
        current={group}
        disabled={!!pendingFile}
        onSelect={props.onSelect}
      />
      <PassageToolbar sidebarToggle={sidebarToggle} value={tools} onChange={setTools}>
        <div className="d-flex gap-1 ms-auto">
          <div ref={setHistoryTarget}>
            {(pendingFile || !queries[current].isSuccess) && <HistoryButtons disabled />}
          </div>
          <ClearAnnotationsButton
            menu={clearMenu}
            fileName={passages[current].fileName}
            multiple={hasMultipleFiles}
            disabled={!!pendingFile}
          />
        </div>
      </PassageToolbar>
      <div className="annotation-passage-review d-flex gap-3">
        {hasMultipleFiles && sidebarOpen && (
          <PassageSidebar
            files={passages}
            current={passages[current]}
            onJump={(target) => {
              const index = passages.indexOf(target);
              setActiveIndex(index);
              setJump({ from: file, index });
            }}
          />
        )}
        {pane}
      </div>
    </>
  );
}
