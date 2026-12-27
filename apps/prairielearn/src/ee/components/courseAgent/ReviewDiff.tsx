import { type FileDiffMetadata, Virtualizer } from '@pierre/diffs';
import { FileDiff, VirtualizerContext } from '@pierre/diffs/react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { filesize } from 'filesize';
import {
  use,
  useCallback,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { Form, ToggleButton, ToggleButtonGroup } from 'react-bootstrap';

import type { ReviewDiffFile } from '../../lib/course-agent/review-diff.js';

import {
  ChangeIcon,
  LineCounts,
  bootstrapThemeType,
  diffViewOptions,
  loadHighlighter,
  parseFile,
  viewerStyle,
} from './diffFiles.js';

const WIDE_QUERY = '(min-width: 992px)';
// Rendering tens of thousands of <option> elements in a native <select> freezes narrow viewports.
const MAX_SELECT_FILES = 200;

function subscribeWide(onChange: () => void) {
  const query = window.matchMedia(WIDE_QUERY);
  query.addEventListener('change', onChange);
  return () => query.removeEventListener('change', onChange);
}

function basename(path: string) {
  return path.slice(path.lastIndexOf('/') + 1);
}

function dirname(path: string) {
  return path.slice(0, Math.max(path.lastIndexOf('/'), 0));
}

/** Why a file shows no lines, or `null` when it does. */
function notice(file: ReviewDiffFile, diff: FileDiffMetadata | null) {
  if (file.hidden) return `Contents not shown (${filesize(file.bytes)}).`;
  if (!diff) return `Binary file (${filesize(file.bytes)}) can't be previewed.`;
  if (diff.hunks.length === 0) {
    return file.change === 'modified' ? 'No content changes.' : 'Empty file.';
  }
  return null;
}

export default function ReviewDiff({ files }: { files: ReviewDiffFile[] }) {
  const id = useId();
  const parsed = useMemo(() => files.map(parseFile), [files]);
  // Finding the languages scans every file, so don't repeat it on each scroll.
  const highlighter = useMemo(() => loadHighlighter(parsed), [parsed]);
  use(highlighter);
  const [preferSplit, setPreferSplit] = useState(true);
  const [atTop, setAtTop] = useState(true);
  const wide = useSyncExternalStore(
    subscribeWide,
    () => window.matchMedia(WIDE_QUERY).matches,
    () => true,
  );
  const diffRef = useRef<HTMLElement>(null);
  const navRef = useRef<HTMLElement>(null);
  const split = wide && preferSplit;
  const themeType = bootstrapThemeType();
  const additions = parsed.reduce((sum, file) => sum + file.additions, 0);
  const deletions = parsed.reduce((sum, file) => sum + file.deletions, 0);
  const hasPatches = parsed.some(({ diff }) => diff !== null);
  const hasHidden = files.some((file) => file.hidden);
  // Pierre shows added and deleted files in one column, so the toggle needs a modified file.
  const canSplit = parsed.some(
    ({ file, diff }) => file.change === 'modified' && diff && diff.hunks.length > 0,
  );
  // CodeView assumes a fixed header height. Measure each file so a wrapped path takes
  // exactly as much space as it needs, including when jumping to a file or the end.
  const fileList = useVirtualizer({
    count: files.length,
    getScrollElement: () => diffRef.current,
    estimateSize: (index) => {
      const { diff } = parsed[index];
      const lines = diff ? (split ? diff.splitLineCount : diff.unifiedLineCount) : 0;
      return (wide ? 80 : 160) + lines * 20;
    },
    // A short review can appear to fit until lines wrap. Only follow the end after scrolling.
    anchorTo: atTop ? 'start' : 'end',
    paddingStart: 16,
    paddingEnd: 16,
    gap: 16,
    overscan: 10,
  });
  // Keep Pierre's line virtualization inside each visible file, sharing the same scroll area.
  const [lineVirtualizer] = useState(() => new Virtualizer());
  useLayoutEffect(() => {
    lineVirtualizer.setup(diffRef.current!);
    return () => lineVirtualizer.cleanUp();
  }, [lineVirtualizer]);
  const navVirtualizer = useVirtualizer({
    count: parsed.length,
    getScrollElement: () => navRef.current,
    estimateSize: () => 48,
    overscan: 10,
  });

  const jumpTo = (index: number) => {
    fileList.scrollToIndex(index, { align: 'start' });
    diffRef.current?.focus({ preventScroll: true });
  };

  // A wrapped path can fill the entire viewport. Leave at least half the space for the diff.
  const observeHeader = useCallback((header: HTMLDivElement | null) => {
    const scroller = diffRef.current;
    if (!header || !scroller) return;
    const observer = new ResizeObserver(() => {
      header.classList.toggle('position-sticky', header.offsetHeight <= scroller.clientHeight / 2);
    });
    observer.observe(header);
    observer.observe(scroller);
    return () => observer.disconnect();
  }, []);

  return (
    <div
      className="d-flex flex-column flex-grow-1"
      style={{ minHeight: 0, ...viewerStyle(themeType) }}
    >
      <div className="d-flex flex-wrap align-items-center gap-2 px-3 py-2 border-bottom">
        <span>
          {files.length === 1 ? '1 file changed' : `${files.length.toLocaleString()} files changed`}
        </span>
        {hasPatches && (
          <>
            <LineCounts additions={additions} deletions={deletions} />
            {hasHidden && <span className="small text-muted">(shown files)</span>}
          </>
        )}
        {!wide && files.length > 1 && files.length <= MAX_SELECT_FILES && (
          <Form.Select
            size="sm"
            className="w-auto mw-100"
            aria-label="Jump to file"
            value=""
            onChange={(event) => jumpTo(Number(event.target.value))}
          >
            <option value="" disabled>
              Jump to file…
            </option>
            {files.map((file, index) => (
              <option key={file.path} value={index}>
                {file.path}
              </option>
            ))}
          </Form.Select>
        )}
        {wide && canSplit && (
          <ToggleButtonGroup
            type="radio"
            name={`${id}-layout`}
            size="sm"
            className="ms-auto"
            aria-label="Diff layout"
            value={split ? 'split' : 'unified'}
            onChange={(value: 'split' | 'unified') => setPreferSplit(value === 'split')}
          >
            <ToggleButton id={`${id}-split`} value="split" variant="outline-secondary">
              Split
            </ToggleButton>
            <ToggleButton id={`${id}-unified`} value="unified" variant="outline-secondary">
              Unified
            </ToggleButton>
          </ToggleButtonGroup>
        )}
      </div>
      <div className="d-flex flex-grow-1" style={{ minHeight: 0 }}>
        {wide && files.length > 1 && (
          <nav
            ref={navRef}
            aria-label="Changed files"
            className="border-end overflow-auto flex-shrink-0 py-2"
            style={{ width: 280 }}
          >
            <ul
              className="list-unstyled mb-0 position-relative"
              style={{ height: navVirtualizer.getTotalSize() }}
            >
              {navVirtualizer.getVirtualItems().map((item) => {
                const { file, additions, deletions, diff } = parsed[item.index];
                return (
                  <li
                    key={file.path}
                    className="position-absolute w-100"
                    style={{ top: 0, transform: `translateY(${item.start}px)`, height: item.size }}
                    aria-setsize={parsed.length}
                    aria-posinset={item.index + 1}
                  >
                    <button
                      type="button"
                      className="btn btn-sm btn-link text-body text-decoration-none w-100 h-100 d-flex align-items-center gap-2 px-3 text-start"
                      title={file.path}
                      onClick={() => jumpTo(item.index)}
                    >
                      <ChangeIcon change={file.change} />
                      <span className="d-flex flex-column flex-grow-1" style={{ minWidth: 0 }}>
                        <span className="text-truncate">{basename(file.path)}</span>
                        <span className="text-truncate text-muted small">{dirname(file.path)}</span>
                      </span>
                      {diff && <LineCounts additions={additions} deletions={deletions} />}
                    </button>
                  </li>
                );
              })}
            </ul>
          </nav>
        )}
        {/* Native End targets the estimated height before wrapped rows have been measured. */}
        {/* oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions */}
        <section
          ref={diffRef}
          aria-label="Proposed changes"
          // Scrollable regions must be reachable by keyboard.
          // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex
          tabIndex={0}
          className="flex-grow-1 overflow-auto"
          style={{ minWidth: 0 }}
          onScroll={(event) => setAtTop(event.currentTarget.scrollTop <= 0)}
          onKeyDown={(event) => {
            if (event.target !== event.currentTarget) return;
            if (event.key === 'End') {
              event.preventDefault();
              fileList.scrollToEnd();
            } else if (event.key === 'Home') {
              event.preventDefault();
              fileList.scrollToOffset(0);
            }
          }}
        >
          <VirtualizerContext value={lineVirtualizer}>
            <ul
              className="list-unstyled mb-0 position-relative"
              style={{ height: fileList.getTotalSize() }}
            >
              {fileList.getVirtualItems().map((item) => {
                const { file, diff, additions, deletions } = parsed[item.index];
                const message = notice(file, diff);
                return (
                  <li
                    key={file.path}
                    ref={fileList.measureElement}
                    data-index={item.index}
                    aria-setsize={files.length}
                    aria-posinset={item.index + 1}
                    className="position-absolute w-100"
                    style={{ top: item.start }}
                  >
                    <div
                      ref={message ? undefined : observeHeader}
                      className="top-0 z-1 small d-flex align-items-center gap-2 px-3 py-2 bg-body-tertiary"
                    >
                      <ChangeIcon change={file.change} />
                      <span className="small text-break flex-grow-1" style={{ minWidth: 0 }}>
                        {file.path}
                      </span>
                      {message ? (
                        <span className="small text-muted text-nowrap">{message}</span>
                      ) : (
                        <LineCounts additions={additions} deletions={deletions} />
                      )}
                    </div>
                    {diff && diff.hunks.length > 0 && (
                      <FileDiff
                        className="d-block"
                        fileDiff={diff}
                        options={{
                          ...diffViewOptions(themeType),
                          diffStyle: split ? 'split' : 'unified',
                          disableFileHeader: true,
                        }}
                      />
                    )}
                  </li>
                );
              })}
            </ul>
          </VirtualizerContext>
        </section>
      </div>
    </div>
  );
}
