import type { CodeViewItem, FileDiffMetadata } from '@pierre/diffs';
import { CodeView, type CodeViewHandle } from '@pierre/diffs/react';
import { useVirtualizer } from '@tanstack/react-virtual';
import clsx from 'clsx';
import { filesize } from 'filesize';
import { useId, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Form, ToggleButton, ToggleButtonGroup } from 'react-bootstrap';

import type { ReviewDiffFile } from '../../lib/course-agent/review-diff.js';

import {
  CHANGES,
  ChangeIcon,
  LineCounts,
  bootstrapThemeType,
  diffViewOptions,
  parseFile,
  viewerStyle,
} from './diffFiles.js';

const WIDE_QUERY = '(min-width: 992px)';
// A <select> with tens of thousands of options freezes the page.
const MAX_SELECT_FILES = 200;
// CodeView positions files before it draws them, so it needs to know their headers' height.
const HEADER_HEIGHT = { wide: 36, narrow: 60 };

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
  switch (file.hidden) {
    case 'file-too-large':
      return 'Contents not shown: file too large';
    case 'diff-too-large':
      return 'Contents not shown: diff too large';
    case 'too-many-deletions':
      return 'Contents not shown: too many deleted files';
    case 'review-too-large':
      return 'Contents not shown: past the 5 MB review limit';
  }
  if (!diff) return `Binary file (${filesize(file.bytes)}) can't be previewed.`;
  if (diff.hunks.length === 0) {
    return file.change === 'modified' ? 'No content changes.' : 'Empty file.';
  }
  return null;
}

/** `CodeView` needs a diff for every file, so binary and hidden files get an empty one. */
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
  const [preferSplit, setPreferSplit] = useState(true);
  const wide = useSyncExternalStore(
    subscribeWide,
    () => window.matchMedia(WIDE_QUERY).matches,
    () => true,
  );
  const viewRef = useRef<CodeViewHandle<undefined, undefined>>(null);
  const navRef = useRef<HTMLElement>(null);
  const split = wide && preferSplit;
  const headerHeight = wide ? HEADER_HEIGHT.wide : HEADER_HEIGHT.narrow;
  const themeType = bootstrapThemeType();
  const additions = parsed.reduce((sum, file) => sum + file.additions, 0);
  const deletions = parsed.reduce((sum, file) => sum + file.deletions, 0);
  const hasPatches = parsed.some(({ diff }) => diff !== null);
  const hiddenCount = files.filter((file) => file.hidden).length;
  // Pierre shows added and deleted files in one column, so the toggle needs a modified file.
  const canSplit = parsed.some(
    ({ file, diff }) => file.change === 'modified' && diff && diff.hunks.length > 0,
  );
  // CodeView mounts only the files and lines near the viewport, so a review that deletes tens of
  // thousands of files opens as quickly as a small one.
  const items = useMemo(
    () =>
      parsed.map(({ file, diff }): CodeViewItem<undefined> => ({
        id: file.path,
        type: 'diff',
        fileDiff: diff ?? emptyFileDiff(file),
      })),
    [parsed],
  );
  const byPath = useMemo(() => new Map(parsed.map((entry) => [entry.file.path, entry])), [parsed]);
  const navVirtualizer = useVirtualizer({
    count: parsed.length,
    getScrollElement: () => navRef.current,
    estimateSize: () => 48,
    overscan: 10,
  });

  const jumpTo = (path: string) => {
    viewRef.current?.scrollTo({ type: 'item', id: path, align: 'start' });
    // Otherwise a keyboard user would have to tab through the rest of the file list.
    viewRef.current?.getInstance()?.getContainerElement()?.focus({ preventScroll: true });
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
        {hasPatches && <LineCounts additions={additions} deletions={deletions} />}
        {hiddenCount > 0 && (
          <span className="small text-muted">
            {hiddenCount === 1 ? '1 file' : `${hiddenCount.toLocaleString()} files`} not shown, but
            included if you approve
          </span>
        )}
        {!wide && files.length > 1 && files.length <= MAX_SELECT_FILES && (
          <Form.Select
            size="sm"
            className="w-auto mw-100"
            aria-label="Jump to file"
            value=""
            onChange={(event) => jumpTo(event.target.value)}
          >
            <option value="" disabled>
              Jump to file…
            </option>
            {files.map((file) => (
              <option key={file.path} value={file.path}>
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
                      onClick={() => jumpTo(file.path)}
                    >
                      <ChangeIcon change={file.change} />
                      <span className="d-flex flex-column flex-grow-1" style={{ minWidth: 0 }}>
                        <span className="text-truncate">{basename(file.path)}</span>
                        <span className="text-truncate text-muted small">{dirname(file.path)}</span>
                      </span>
                      {file.hidden && (
                        <span className="small text-muted text-nowrap">Not shown</span>
                      )}
                      {diff && <LineCounts additions={additions} deletions={deletions} />}
                    </button>
                  </li>
                );
              })}
            </ul>
          </nav>
        )}
        <CodeView
          ref={viewRef}
          items={items}
          className="flex-grow-1"
          style={{ minWidth: 0, overflow: 'auto' }}
          containerRef={(element) => {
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
            itemMetrics: { diffHeaderHeight: headerHeight },
            layout: { paddingTop: 16, paddingBottom: 16, gap: 16 },
          }}
          renderCustomHeader={(item) => {
            const { file, diff, additions, deletions } = byPath.get(item.id)!;
            const message = notice(file, diff);
            return (
              <div
                className={clsx(
                  'd-flex px-3 bg-body-tertiary',
                  wide ? 'align-items-center gap-2' : 'flex-column justify-content-center',
                )}
                style={{ height: headerHeight }}
              >
                <div
                  className={clsx('d-flex align-items-center gap-2 small', wide && 'flex-grow-1')}
                  style={{ minWidth: 0 }}
                  title={file.path}
                  role="heading"
                  aria-level={3}
                >
                  <ChangeIcon change={file.change} />
                  <span className="d-flex" style={{ minWidth: 0 }}>
                    <span className="text-truncate">{dirname(file.path)}</span>
                    <span className="text-truncate flex-shrink-0 mw-100">
                      {file.path.includes('/') && '/'}
                      {basename(file.path)}
                    </span>
                  </span>
                </div>
                {message ? (
                  <span className="small text-muted text-nowrap">{message}</span>
                ) : (
                  <LineCounts additions={additions} deletions={deletions} />
                )}
              </div>
            );
          }}
        />
      </div>
    </div>
  );
}
