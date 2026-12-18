import clsx from 'clsx';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import ListGroup from 'react-bootstrap/ListGroup';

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
  return { scrollPaneRef, nearby, current: visible.size ? Math.min(...visible) : selected };
}

function PassageSidebar({
  title,
  files,
  current,
  onJump,
}: {
  title: string;
  files: EditorFile[];
  current: number;
  onJump: (index: number) => void;
}) {
  const listRef = useRef<HTMLDivElement>(null);

  // Follow the file in view without scrolling the grading page.
  useLayoutEffect(() => {
    const list = listRef.current!;
    const item = list.children[current] as HTMLElement;
    const bottom = item.offsetTop + item.offsetHeight;
    if (item.offsetTop < list.scrollTop) {
      list.scrollTop = item.offsetTop;
    } else if (bottom > list.scrollTop + list.clientHeight) {
      list.scrollTop = bottom - list.clientHeight;
    }
  }, [current]);

  return (
    <nav
      aria-label={title}
      className="annotation-passage-sidebar d-flex flex-column border rounded overflow-hidden"
    >
      <div className="d-flex align-items-center justify-content-between border-bottom bg-body-tertiary px-3 py-2">
        {title}
        <span className="badge text-bg-secondary">{files.length}</span>
      </div>
      <ListGroup ref={listRef} variant="flush" className="position-relative overflow-auto">
        {files.map(({ fileName, label }, index) => (
          <ListGroup.Item
            key={fileName}
            as="button"
            type="button"
            aria-current={current === index ? 'location' : undefined}
            className="text-start text-break px-2 py-2"
            action
            onClick={() => onJump(index)}
          >
            {label}
          </ListGroup.Item>
        ))}
      </ListGroup>
    </nav>
  );
}

export function PassageReview(props: EditorViewProps) {
  const { file } = props;
  const isCode = file.kind === 'code';
  const sidebarTitle = isCode ? 'Code files' : 'Text submissions';
  const [tools, setTools] = useState(DEFAULT_PASSAGE_TOOLS);
  const { groups, current: group } = useEditorGroups(props);
  const passages = group.files;
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [focused, setFocused] = useState<number>();
  const [jump, setJump] = useState<{ from: EditorFile; index: number }>();
  if (jump && jump.from !== file) setJump(undefined);
  const selected = passages.indexOf(file);
  const index = jump?.index ?? selected;
  const { scrollPaneRef, nearby, current } = usePassageViewport(passages.length, selected);
  const target = jump ?? file;
  const openedAtRef = useRef<{ target: typeof target; offset: number }>(undefined);
  const { pendingFile, queries, draftProps } = useReviewFiles(props, passages, nearby);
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
    <div
      ref={scrollPaneRef}
      className={clsx('annotation-passage-files overflow-auto', isCode && 'annotation-code-files')}
    >
      {passages.map((candidate, i) => {
        const key = getAnnotationFileKey(candidate);
        const show = nearby.has(i) || pendingFile === candidate || focused === i;
        return (
          <section
            key={key}
            aria-label={candidate.label}
            inert={!!pendingFile && pendingFile !== candidate}
            onFocusCapture={() => setFocused(i)}
            onBlurCapture={() => setFocused(undefined)}
          >
            <FileDraft
              {...props}
              {...draftProps(i)}
              offscreen={!show}
              highlightColor={tools.tool === 'highlight' ? tools.highlightColor : undefined}
            />
          </section>
        );
      })}
    </div>
  );

  const sidebarToggle = (
    <SidebarToggle
      name={sidebarTitle.toLowerCase()}
      expanded={sidebarOpen}
      onToggle={() => setSidebarOpen((open) => !open)}
    />
  );

  return (
    <>
      <EditorHeader
        title={isCode ? 'Review code files' : 'Annotate text submissions'}
        groups={groups}
        current={group}
        disabled={!!pendingFile}
        onSelect={props.onSelect}
      >
        <PassageToolbar
          label={isCode ? 'Code review tools' : 'Text annotation tools'}
          sidebarToggle={sidebarToggle}
          value={tools}
          onChange={setTools}
        />
      </EditorHeader>
      <div className="annotation-passage-review d-flex gap-3">
        {sidebarOpen && (
          <PassageSidebar
            title={sidebarTitle}
            files={passages}
            current={current}
            onJump={(index) => setJump({ from: file, index })}
          />
        )}
        {pane}
      </div>
    </>
  );
}
