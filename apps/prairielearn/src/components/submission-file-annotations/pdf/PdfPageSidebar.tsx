import clsx from 'clsx';
import {
  type ReactNode,
  Suspense,
  lazy,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';

import { getPageAnnotations } from '../../../lib/submission-file-annotations/pdf.js';
import { observeVisibleChildren } from '../observe-visible-children.js';

import { displayedPages } from './image-rotation.js';
import type { PdfPageLocation, PdfSection } from './load-pdf.js';

// The canvas renderer uses browser APIs and is shared with the lazily loaded annotator.
const PdfCanvas = lazy(async () => ({
  default: (await import('./PdfCanvas.js')).PdfCanvas,
}));

function PageThumbnails({
  count,
  children,
}: {
  count: number;
  children: (visible: Set<number>) => ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(() => new Set<number>());
  // A single observer per file keeps only nearby thumbnails mounted.
  useEffect(
    () => observeVisibleChildren(ref.current!, setVisible, { rootMargin: '120px' }),
    [count],
  );
  return (
    <div ref={ref} className="d-flex flex-column gap-2">
      {children(visible)}
    </div>
  );
}

export function PdfPageSidebar({
  sections,
  current,
  onNavigate,
  onNearby,
}: {
  sections: PdfSection[];
  current: PdfPageLocation;
  onNavigate: (target: PdfPageLocation) => void;
  onNearby: (indices: Set<number>) => void;
}) {
  const listRef = useRef<HTMLDivElement>(null);
  const activeRef = useRef<HTMLButtonElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const lastScrollTopRef = useRef(0);
  const multipleFiles = sections.length > 1;
  const currentFile = sections.find((section) => section.fileName === current.fileName);

  // Keep the active thumbnail below the sticky filename without scrolling the grading page.
  const revealActive = useEffectEvent(() => {
    const list = listRef.current!;
    const active = activeRef.current;
    if (!active) return;
    const top = active.offsetTop - (headingRef.current?.offsetHeight ?? 0);
    const bottom = active.offsetTop + active.offsetHeight;
    if (top < list.scrollTop) {
      list.scrollTop = top;
    } else if (bottom > list.scrollTop + list.clientHeight) {
      list.scrollTop = Math.min(top, bottom - list.clientHeight);
    }
    lastScrollTopRef.current = list.scrollTop;
  });
  useLayoutEffect(() => {
    revealActive();
  }, [current.fileName, current.page, currentFile?.loaded]);

  // Scrolling the sidebar can reveal files far from the main viewport.
  useEffect(() => {
    const list = listRef.current!;
    const stop = observeVisibleChildren(list, onNearby, { root: list, rootMargin: '180px 0px' });
    // A file above the current one can expand from a placeholder to many pages.
    // Don't pull the list back if the grader scrolled away to browse other files.
    const resize = new ResizeObserver((entries) => {
      if (
        list.scrollTop === lastScrollTopRef.current ||
        entries.some((entry) => entry.target === list)
      ) {
        revealActive();
      }
    });
    resize.observe(list);
    for (const group of list.children) resize.observe(group);
    return () => {
      resize.disconnect();
      stop();
    };
  }, [onNearby, sections.length]);

  return (
    <aside
      className="page-sidebar d-flex flex-column bg-body border-end overflow-hidden"
      aria-label="Document pages"
    >
      <div ref={listRef} className="page-list position-relative overflow-auto">
        {sections.map(({ fileName, loaded, document, error }) => {
          const activeFile = current.fileName === fileName;
          const pages = loaded ? displayedPages(loaded.pages, document?.imageRotation) : [null];
          return (
            <div key={fileName} className="d-flex flex-column gap-2">
              {multipleFiles && (
                <h3
                  ref={activeFile ? headingRef : undefined}
                  className="page-file-name position-sticky top-0 z-1 bg-body-tertiary border-bottom p-2 fw-semibold text-break mb-0"
                >
                  {fileName}
                </h3>
              )}
              <PageThumbnails count={pages.length}>
                {(visible) =>
                  pages.map((geometry, index) => {
                    const page = index + 1;
                    const active = activeFile && (current.page === page || !geometry);
                    const count = document ? getPageAnnotations(document, page).length : 0;
                    return (
                      <button
                        key={page}
                        ref={active ? activeRef : undefined}
                        type="button"
                        className={clsx(
                          'page-thumb position-relative d-flex flex-column align-items-center gap-2 w-100 border-0 text-body',
                          { active },
                        )}
                        aria-label={`Go to page ${page}${multipleFiles ? ` of ${fileName}` : ''}`}
                        aria-current={active ? 'page' : undefined}
                        onClick={() => onNavigate({ fileName, page })}
                      >
                        {geometry && loaded ? (
                          <>
                            <div
                              className="thumb-frame position-relative overflow-hidden bg-white shadow-sm"
                              style={{ aspectRatio: `${geometry.width}/${geometry.height}` }}
                            >
                              {visible.has(index) && (
                                <Suspense fallback={null}>
                                  <PdfCanvas
                                    pdf={loaded.pdf}
                                    pageNumber={page}
                                    imageRotation={document?.imageRotation}
                                    width={110}
                                    thumbnail
                                  />
                                </Suspense>
                              )}
                              {count > 0 && (
                                <span className="annotation-count badge position-absolute bottom-0 end-0 m-1 bg-primary rounded-1">
                                  {count}
                                </span>
                              )}
                            </div>
                            <span>Page {page}</span>
                          </>
                        ) : (
                          <span
                            className="thumb-frame d-flex align-items-center justify-content-center text-body-secondary small"
                            style={{ aspectRatio: '8.5 / 11' }}
                          >
                            {error ? 'Unavailable' : 'Loading…'}
                          </span>
                        )}
                      </button>
                    );
                  })
                }
              </PageThumbnails>
            </div>
          );
        })}
      </div>
    </aside>
  );
}
