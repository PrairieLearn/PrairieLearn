import { Virtualizer } from '@pierre/diffs/react';
import { filesize } from 'filesize';
import { use, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Form, ToggleButton, ToggleButtonGroup } from 'react-bootstrap';

import type { ReviewDiffFile } from '../../lib/course-agent/review-diff.js';

import {
  CHANGES,
  ChangeIcon,
  FileChanges,
  LineCounts,
  bootstrapThemeType,
  loadHighlighter,
  parseFile,
  viewerStyle,
} from './diffFiles.js';

function previewNotice(file: ReviewDiffFile) {
  const description = `${CHANGES[file.change].label} · ${filesize(file.bytes)}`;
  if (file.omitted === 'limit') return `${description} · This review reached its preview limit.`;
  if (file.omitted === 'large') return `${description} · This change is too large to preview.`;
  return `${description} · Binary file can't be previewed.`;
}

const WIDE_QUERY = '(min-width: 992px)';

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
  const sectionsRef = useRef(new Map<string, HTMLElement>());
  const split = wide && preferSplit;
  const themeType = bootstrapThemeType();
  const omitted = files.filter((file) => file.patch === null).length;
  const additions = parsed.reduce((sum, file) => sum + file.additions, 0);
  const deletions = parsed.reduce((sum, file) => sum + file.deletions, 0);
  // Only modified files render split, so the toggle would do nothing without one.
  const canSplit = parsed.some(
    ({ file, diff }) => file.change === 'modified' && diff && diff.hunks.length > 0,
  );

  const jumpTo = (path: string) => {
    const section = sectionsRef.current.get(path);
    section?.scrollIntoView({ block: 'start' });
    section?.focus({ preventScroll: true });
  };

  return (
    <div
      className="d-flex flex-column flex-grow-1"
      style={{ minHeight: 0, ...viewerStyle(themeType) }}
    >
      <div className="d-flex flex-wrap align-items-center gap-2 px-3 py-2 border-bottom">
        <span>{files.length === 1 ? '1 file changed' : `${files.length} files changed`}</span>
        {omitted < files.length && <LineCounts additions={additions} deletions={deletions} />}
        {omitted > 0 && (
          <span className="small text-body-secondary">
            Approval includes {omitted} {omitted === 1 ? 'file' : 'files'} without previews.
          </span>
        )}
        {!wide && files.length > 1 && (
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
            aria-label="Changed files"
            className="border-end overflow-auto position-relative flex-shrink-0 py-2"
            style={{ width: 280 }}
          >
            <ul className="list-unstyled mb-0">
              {parsed.map(({ file, additions, deletions, diff }) => (
                <li key={file.path}>
                  <button
                    type="button"
                    className="btn btn-sm btn-link text-body text-decoration-none w-100 d-flex align-items-center gap-2 px-3 text-start"
                    title={file.path}
                    onClick={() => jumpTo(file.path)}
                  >
                    <ChangeIcon change={file.change} />
                    <span className="d-flex flex-column flex-grow-1" style={{ minWidth: 0 }}>
                      <span className="text-truncate">{basename(file.path)}</span>
                      <span className="text-truncate text-muted small">{dirname(file.path)}</span>
                    </span>
                    {diff && <LineCounts additions={additions} deletions={deletions} />}
                  </button>
                </li>
              ))}
            </ul>
          </nav>
        )}
        <Virtualizer
          className="flex-grow-1 overflow-auto position-relative"
          contentClassName="d-flex flex-column gap-3 p-3"
        >
          {parsed.map(({ file, diff }) => (
            <section
              key={file.path}
              ref={(element) => {
                if (element) sectionsRef.current.set(file.path, element);
                else sectionsRef.current.delete(file.path);
              }}
              // Lets keyboard users scroll the diff, which Pierre doesn't make focusable.
              // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex
              tabIndex={0}
              aria-label={`${CHANGES[file.change].label}: ${file.path}`}
              className="border rounded overflow-hidden flex-shrink-0"
              style={{ scrollMarginTop: '1rem' }}
            >
              <FileChanges
                file={file}
                diff={diff}
                themeType={themeType}
                split={split}
                noPreviewNotice={diff ? undefined : previewNotice(file)}
              />
            </section>
          ))}
        </Virtualizer>
      </div>
    </div>
  );
}
