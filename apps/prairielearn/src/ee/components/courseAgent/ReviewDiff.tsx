import type { CodeViewItem, FileDiffMetadata } from '@pierre/diffs';
import { CodeView, type CodeViewHandle } from '@pierre/diffs/react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { filesize } from 'filesize';
import { use, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Button, Form, ToggleButton, ToggleButtonGroup } from 'react-bootstrap';

import { OverlayTrigger } from '@prairielearn/ui';

import type { ReviewDiffFile } from '../../lib/course-agent/review-diff.js';

import {
  CHANGES,
  ChangeIcon,
  LineCounts,
  bootstrapThemeType,
  diffViewOptions,
  loadHighlighter,
  parseFile,
  viewerStyle,
} from './diffFiles.js';

// CodeView needs the same height for every header, even when a path is very long.
const HEADER_HEIGHT = 44;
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

/**
 * Empty diff stub for binary and hidden files so CodeView renders their custom header without
 * running `parseDiffFromFile` tens of thousands of times on mount.
 */
function emptyFileDiff(file: ReviewDiffFile): FileDiffMetadata {
  return {
    name: file.path,
    type: CHANGES[file.change].type,
    hunks: [],
    splitLineCount: 0,
    unifiedLineCount: 0,
    isPartial: true,
    deletionLines: [],
    additionLines: [],
    deletionCharacterCount: 0,
    additionCharacterCount: 0,
  };
}

export default function ReviewDiff({ files }: { files: ReviewDiffFile[] }) {
  const id = useId();
  const parsed = useMemo(() => files.map(parseFile), [files]);
  use(loadHighlighter(parsed));
  const [preferSplit, setPreferSplit] = useState(true);
  const wide = useSyncExternalStore(
    subscribeWide,
    () => window.matchMedia(WIDE_QUERY).matches,
    () => true,
  );
  const viewRef = useRef<CodeViewHandle<undefined, undefined>>(null);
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
  // With no deletion patches to display, use measured rows so paths can wrap freely.
  // CodeView needs a fixed header height to position files and scroll to the end.
  const codeView = useMemo(() => {
    if (parsed.every(({ file }) => file.hidden)) return null;
    const items = parsed.map(({ file, diff }): CodeViewItem<undefined> => ({
      id: file.path,
      type: 'diff',
      fileDiff: diff ?? emptyFileDiff(file),
    }));
    return { items, byPath: new Map(parsed.map((entry) => [entry.file.path, entry])) };
  }, [parsed]);
  const deletionList = useVirtualizer({
    enabled: codeView === null,
    count: files.length,
    getScrollElement: () => diffRef.current,
    estimateSize: () => (wide ? 80 : 112),
    overscan: 10,
  });
  const navVirtualizer = useVirtualizer({
    count: parsed.length,
    getScrollElement: () => navRef.current,
    estimateSize: () => 48,
    overscan: 10,
  });

  const jumpTo = (index: number) => {
    if (codeView) {
      viewRef.current?.scrollTo({ type: 'item', id: files[index].path, align: 'start' });
    } else {
      deletionList.scrollToIndex(index, { align: 'start' });
    }
    diffRef.current?.focus({ preventScroll: true });
  };

  return (
    <div
      className="d-flex flex-column flex-grow-1"
      style={{ minHeight: 0, ...viewerStyle(themeType) }}
    >
      <div className="d-flex flex-wrap align-items-center gap-2 px-3 py-2 border-bottom">
        <span>
          {files.length === 1 ? '1 file changed' : `${files.length.toLocaleString()} files changed`}
        </span>
        {!codeView && <span className="small text-muted">Deleted files · Contents not shown</span>}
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
        {codeView ? (
          <CodeView
            ref={viewRef}
            items={codeView.items}
            className="flex-grow-1"
            style={{ minWidth: 0, overflow: 'auto' }}
            containerRef={(element) => {
              diffRef.current = element;
              // Lets keyboard users scroll the diff.
              if (!element) return;
              element.tabIndex = 0;
              element.setAttribute('role', 'region');
              element.setAttribute('aria-label', 'Proposed changes');
            }}
            options={{
              ...diffViewOptions(themeType),
              diffStyle: split ? 'split' : 'unified',
              stickyHeaders: true,
              itemMetrics: { diffHeaderHeight: HEADER_HEIGHT },
              layout: { paddingTop: 16, paddingBottom: 16, gap: 16 },
            }}
            renderCustomHeader={(item) => {
              const { file, diff, additions, deletions } = codeView.byPath.get(item.id)!;
              const message = notice(file, diff);
              return (
                <div
                  className="d-flex align-items-center gap-2 px-3 bg-body-tertiary"
                  style={{ height: HEADER_HEIGHT }}
                >
                  <ChangeIcon change={file.change} />
                  <OverlayTrigger
                    container={() => diffRef.current?.parentElement ?? null}
                    trigger="click"
                    placement="auto"
                    popover={{
                      header: 'File path',
                      props: {
                        onKeyDown: (event) => {
                          // Escape should close just the path, leaving the review open.
                          if (event.key === 'Escape') event.stopPropagation();
                        },
                      },
                      body: <code className="text-break">{file.path}</code>,
                    }}
                    rootClose
                  >
                    <Button
                      variant="link"
                      className="d-flex align-items-center p-0 me-auto text-body text-decoration-none overflow-hidden"
                      title={file.path}
                    >
                      <span className="small text-truncate">{dirname(file.path)}</span>
                      <span className="small text-truncate flex-shrink-0 mw-100">
                        {file.path.includes('/') && '/'}
                        {basename(file.path)}
                      </span>
                    </Button>
                  </OverlayTrigger>
                  {message ? (
                    <span className="small text-muted text-nowrap">{message}</span>
                  ) : (
                    <LineCounts additions={additions} deletions={deletions} />
                  )}
                </div>
              );
            }}
          />
        ) : (
          <section
            ref={diffRef}
            aria-label="Proposed changes"
            // Scrollable regions must be reachable by keyboard.
            // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex
            tabIndex={0}
            className="flex-grow-1 overflow-auto"
            style={{ minWidth: 0 }}
          >
            <ul
              className="list-unstyled mb-0 position-relative"
              style={{ height: deletionList.getTotalSize() }}
            >
              {deletionList.getVirtualItems().map((item) => {
                const file = files[item.index];
                return (
                  <li
                    key={file.path}
                    ref={deletionList.measureElement}
                    data-index={item.index}
                    aria-setsize={files.length}
                    aria-posinset={item.index + 1}
                    className="position-absolute w-100 border-bottom px-3 py-2 d-flex gap-2 align-items-start"
                    style={{ top: 0, transform: `translateY(${item.start}px)` }}
                  >
                    <ChangeIcon change={file.change} />
                    <span
                      className="small"
                      style={{ overflowWrap: 'anywhere', whiteSpace: 'break-spaces', minWidth: 0 }}
                    >
                      {Array.from(file.path.matchAll(/[^/]+\/?/g), (part) => (
                        <span key={part.index} className="d-inline-block mw-100">
                          {part[0]}
                        </span>
                      ))}
                    </span>
                    <span className="small text-muted text-nowrap ms-auto">
                      {filesize(file.bytes)}
                    </span>
                  </li>
                );
              })}
            </ul>
          </section>
        )}
      </div>
    </div>
  );
}
