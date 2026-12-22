import {
  type ReactNode,
  type RefObject,
  createContext,
  use,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import ButtonToolbar from 'react-bootstrap/ButtonToolbar';

import { type PageGeometry } from '../../../lib/submission-file-annotations/pdf.js';
import { Icon, IconButton } from '../Icon.js';
import { SidebarToggle } from '../SidebarToggle.js';
import { observeVisibleChildren } from '../observe-visible-children.js';

import { PdfPageSidebar } from './PdfPageSidebar.js';
import {
  type BrushSettings,
  DEFAULT_BRUSH,
  EMOJI_SIZES,
  type EmojiStampSettings,
  type Tool,
} from './editor-tools.js';
import { EMOJI_CATALOG } from './emojis.js';
import { displayedPages } from './image-rotation.js';
import type { PdfPageLocation, PdfSection } from './load-pdf.js';
import { SIDE_MARGIN } from './page-layout.js';

interface Workspace {
  viewportRef: RefObject<HTMLDivElement | null>;
  cancelGestureRef: RefObject<(() => void) | null>;
  toolbar: HTMLDivElement | null;
  hasMultiplePages: boolean;
  hasImages: boolean;
  clearMenu: {
    annotated: PdfSection[];
    onToggle: (open: boolean) => void;
  };
  current: PdfPageLocation;
  pendingFileName?: string;
  setCurrent: (target: PdfPageLocation) => void;
  available: number;
  zoom?: number;
  tool: Tool;
  setTool: (tool: Tool) => void;
  brush: BrushSettings;
  setBrush: (patch: Partial<BrushSettings>) => void;
  stamp: EmojiStampSettings;
  setStamp: (stamp: EmojiStampSettings) => void;
}

const WorkspaceContext = createContext<Workspace | null>(null);

export function usePdfWorkspace() {
  return use(WorkspaceContext)!;
}

// Fit each document independently. A large photo shouldn't shrink neighboring worksheets.
function dimensions(pages: PageGeometry[], available: number, zoom?: number) {
  const paperWidth = Math.max(...pages.map((geometry) => geometry.width));
  const width = paperWidth + 2 * SIDE_MARGIN;
  const factor = zoom ?? width / (paperWidth + 160);
  return { width, zoom: factor, scale: Math.min(1.25, available / width) * factor };
}

export function PdfPages({
  pages,
  padding,
  pinnedPage,
  children,
}: {
  pages: PageGeometry[];
  padding: { top: number; bottom: number };
  pinnedPage?: number;
  children: (number: number, scale: number) => ReactNode;
}) {
  const { viewportRef, available, zoom } = usePdfWorkspace();
  const slotsRef = useRef<HTMLDivElement>(null);
  const [nearby, setNearby] = useState<Set<number>>(() => new Set());
  const { width, scale } = dimensions(pages, available, zoom);

  // Keep the slots in the scroll area, but mount only nearby pages and unfinished edits.
  useEffect(
    () =>
      observeVisibleChildren(slotsRef.current!, setNearby, {
        root: viewportRef.current,
        rootMargin: '600px 0px',
      }),
    [viewportRef, pages.length],
  );

  return (
    <div ref={slotsRef} className="d-flex flex-column gap-3">
      {pages.map((geometry, index) => (
        <div
          // Page order is fixed by the original document.
          // oxlint-disable-next-line react/no-array-index-key
          key={index}
          data-page={index + 1}
          data-testid="annotation-page"
          className="page-slot position-relative mx-auto"
          style={{
            width: width * scale,
            height: (geometry.height + padding.top + padding.bottom) * scale,
            paddingTop: padding.top * scale,
          }}
        >
          {scale > 0 &&
            (nearby.has(index) || pinnedPage === index + 1) &&
            children(index + 1, scale)}
        </div>
      ))}
    </div>
  );
}

function pageAnchor(viewport: HTMLDivElement, slot: HTMLElement) {
  const y = viewport.scrollTop + viewport.clientHeight / 2 - slot.offsetTop;
  return {
    slot,
    scrollTop: viewport.scrollTop,
    top: slot.offsetTop,
    left: slot.offsetLeft,
    width: slot.offsetWidth,
    height: slot.offsetHeight,
    viewportWidth: viewport.clientWidth,
    viewportHeight: viewport.clientHeight,
    x:
      (viewport.scrollLeft + viewport.clientWidth / 2 - slot.offsetLeft) /
      Math.max(1, slot.offsetWidth),
    y: Math.max(0, Math.min(1, y / Math.max(1, slot.offsetHeight))),
  };
}

export function PdfViewport({
  sections,
  hasImages,
  target,
  current,
  onCurrent,
  pendingFileName,
  clearMenu,
  onNearby,
  onSidebarNearby,
  children,
}: {
  sections: PdfSection[];
  hasImages: boolean;
  target: PdfPageLocation;
  current: PdfPageLocation;
  onCurrent: (target: PdfPageLocation) => void;
  pendingFileName?: string;
  clearMenu: Workspace['clearMenu'];
  onNearby: (indices: Set<number>) => void;
  onSidebarNearby: (indices: Set<number>) => void;
  children: (index: number) => ReactNode;
}) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const stripRef = useRef<HTMLDivElement>(null);
  const cancelGestureRef = useRef<(() => void) | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [toolbar, setToolbar] = useState<HTMLDivElement | null>(null);
  const [tool, setTool] = useState<Tool>('pen');
  const [brush, setBrush] = useState(DEFAULT_BRUSH);
  const [stamp, setStamp] = useState<EmojiStampSettings>({
    text: EMOJI_CATALOG[0].emoji,
    scale: EMOJI_SIZES.Medium,
  });
  const [zoomOverride, setZoom] = useState<number>();
  const [available, setAvailable] = useState<DOMRectReadOnly>();
  const anchorRef = useRef<ReturnType<typeof pageAnchor>>(undefined);
  const requestedRef = useRef<PdfPageLocation>(undefined);
  const multiple = sections.length > 1;
  const locations = sections.flatMap(({ fileName, loaded }) =>
    Array.from({ length: loaded?.pages.length ?? 1 }, (_, i) => ({ fileName, page: i + 1 })),
  );
  const hasMultiplePages = locations.length > 1;
  const fileIndex = sections.findIndex((section) => section.fileName === current.fileName);
  const active = sections[fileIndex];
  const index = locations.findIndex(
    ({ fileName, page }) => fileName === current.fileName && page === current.page,
  );
  const { zoom, scale } = active.loaded
    ? dimensions(
        displayedPages(active.loaded.pages, active.document?.imageRotation),
        available?.width ?? 0,
        zoomOverride,
      )
    : { zoom: zoomOverride ?? 1, scale: 0 };

  // The strip holds one stable section per file, including files awaiting conversion.
  useEffect(() => {
    const viewport = viewportRef.current!;
    const resize = new ResizeObserver(([entry]) => setAvailable(entry.contentRect));
    resize.observe(viewport);
    const stop = observeVisibleChildren(stripRef.current!, onNearby, {
      root: viewport,
      rootMargin: '600px 0px',
    });
    return () => {
      resize.disconnect();
      stop();
    };
  }, [onNearby, sections.length]);

  function slotFor(location: PdfPageLocation) {
    const section = stripRef.current!.children[
      sections.findIndex((item) => item.fileName === location.fileName)
    ] as HTMLElement;
    return section.querySelector<HTMLElement>(`[data-page="${location.page}"]`) ?? section;
  }

  function changePage(next: PdfPageLocation) {
    const viewport = viewportRef.current!;
    const slot = slotFor(next);
    viewport.scrollTop =
      slot.offsetTop - Math.max(12, (viewport.clientHeight - slot.offsetHeight) / 2);
    anchorRef.current = pageAnchor(viewport, slot);
    onCurrent(next);
  }

  // Preserve the same point on the same sheet through zoom, rotation, and late
  // page insertion above it. A newly opened file starts at its first page.
  useLayoutEffect(() => {
    if (!available) return;
    const viewport = viewportRef.current!;
    const anchor = anchorRef.current;
    const slot = slotFor(current);
    if (requestedRef.current !== target) {
      requestedRef.current = target;
      changePage(target);
      viewport.scrollLeft = (viewport.scrollWidth - viewport.clientWidth) / 2;
      anchorRef.current = pageAnchor(viewport, slotFor(target));
      return;
    }
    if (
      anchor?.slot === slot &&
      (anchor.top !== slot.offsetTop ||
        anchor.left !== slot.offsetLeft ||
        anchor.width !== slot.offsetWidth ||
        anchor.height !== slot.offsetHeight ||
        anchor.viewportHeight !== viewport.clientHeight ||
        anchor.viewportWidth !== viewport.clientWidth)
    ) {
      viewport.scrollTop =
        slot.offsetTop + anchor.y * slot.offsetHeight - viewport.clientHeight / 2;
      viewport.scrollLeft =
        slot.offsetLeft + anchor.x * slot.offsetWidth - viewport.clientWidth / 2;
    } else if (anchor?.slot !== slot && anchor?.slot.contains(slot)) {
      viewport.scrollTop =
        slot.offsetTop - Math.max(12, (viewport.clientHeight - slot.offsetHeight) / 2);
      viewport.scrollLeft = (viewport.scrollWidth - viewport.clientWidth) / 2;
    }
    anchorRef.current = pageAnchor(viewport, slot);
  });

  function trackPage(viewport: HTMLDivElement) {
    if (!available) return;
    const previous = anchorRef.current;
    let next = current;
    const limit = viewport.scrollHeight - viewport.clientHeight;
    // Explicit navigation can leave the first or last page off center.
    if (limit > 0 && previous?.scrollTop !== viewport.scrollTop) {
      const middle = viewport.scrollTop + viewport.clientHeight / 2;
      let first = 0;
      let last = locations.length - 1;
      while (first < last) {
        const mid = Math.ceil((first + last) / 2);
        if (slotFor(locations[mid]).offsetTop <= middle) first = mid;
        else last = mid - 1;
      }
      if (viewport.scrollTop <= 0) next = locations[0];
      else if (limit - viewport.scrollTop < 1) next = locations.at(-1)!;
      else next = locations[first];
    }
    anchorRef.current = pageAnchor(viewport, slotFor(next));
    if (next.fileName !== current.fileName || next.page !== current.page) onCurrent(next);
  }

  return (
    <WorkspaceContext
      value={{
        viewportRef,
        cancelGestureRef,
        current,
        setCurrent: onCurrent,
        toolbar,
        hasMultiplePages,
        hasImages,
        clearMenu,
        available: available?.width ?? 0,
        zoom: zoomOverride,
        tool,
        setTool,
        brush,
        setBrush: (patch) => setBrush((previous) => ({ ...previous, ...patch })),
        stamp,
        setStamp,
        pendingFileName,
      }}
    >
      <div className="pl-pdf-annotator">
        <div className="editor-shell d-flex flex-column position-relative border rounded overflow-hidden">
          <ButtonToolbar className="bg-body-tertiary border-bottom" aria-label="Annotation tools">
            {hasMultiplePages && (
              <SidebarToggle
                name="pages"
                expanded={sidebarOpen}
                onToggle={() => setSidebarOpen((open) => !open)}
              />
            )}
            <div ref={setToolbar} style={{ display: 'contents' }} />
          </ButtonToolbar>
          <div className="workspace d-flex">
            {hasMultiplePages && sidebarOpen && (
              <PdfPageSidebar
                sections={sections}
                current={current}
                onNavigate={changePage}
                onNearby={onSidebarNearby}
              />
            )}
            <main className="editing-area d-flex flex-column bg-body-secondary overflow-hidden">
              <div
                ref={viewportRef}
                tabIndex={-1}
                className="page-viewport position-relative overflow-auto"
                onScroll={(event) => trackPage(event.currentTarget)}
              >
                <div ref={stripRef} className="document-strip d-flex flex-column gap-4">
                  {sections.map(({ fileName }, i) => (
                    <section
                      key={fileName}
                      aria-label={fileName}
                      inert={!!pendingFileName && pendingFileName !== fileName}
                      onPointerDownCapture={(event) => {
                        const page = (event.target as Element).closest<HTMLElement>('[data-page]');
                        if (pendingFileName || !page) return;
                        const number = Number(page.dataset.page);
                        if (fileName !== current.fileName || number !== current.page) {
                          onCurrent({ fileName, page: number });
                        }
                      }}
                    >
                      {multiple && (
                        <h3 className="document-divider h6 text-break text-body-secondary d-flex align-items-center position-sticky start-0 mb-3 user-select-none">
                          {fileName}
                        </h3>
                      )}
                      {children(i)}
                    </section>
                  ))}
                </div>
              </div>
              <div className="view-controls d-flex flex-shrink-0 align-items-center gap-2 bg-body-tertiary border-top">
                {hasMultiplePages && (
                  <div className="d-flex align-items-center gap-1 small text-nowrap">
                    <IconButton
                      icon="chevron-left"
                      size={18}
                      label="Previous page"
                      disabled={index === 0}
                      onClick={() => changePage(locations[index - 1])}
                    />
                    <span className="px-1">
                      {multiple ? `File ${fileIndex + 1} of ${sections.length}, page` : 'Page'}{' '}
                      {current.page} of {active.loaded?.pages.length ?? '…'}
                    </span>
                    <IconButton
                      icon="chevron-right"
                      size={18}
                      label="Next page"
                      disabled={index === locations.length - 1}
                      onClick={() => changePage(locations[index + 1])}
                    />
                  </div>
                )}
                <span className="view-status text-truncate flex-grow-1 text-center text-body-secondary">
                  {multiple
                    ? current.fileName
                    : active.document &&
                        Object.values(active.document.annotations).some((items) => items.length)
                      ? 'Markup stays editable'
                      : 'Ready to annotate'}
                </span>
                <div className="zoom-controls d-flex align-items-center gap-1 small ms-auto">
                  <IconButton
                    icon="dash-lg"
                    label="Zoom out"
                    disabled={zoom <= 0.5}
                    onClick={() => setZoom(Math.max(0.5, zoom - 0.2))}
                  />
                  <span>{scale ? `${Math.round(scale * 100)}%` : '…'}</span>
                  <IconButton
                    icon="plus-lg"
                    label="Zoom in"
                    disabled={zoom >= 2.6}
                    onClick={() => setZoom(Math.min(2.6, zoom + 0.2))}
                  />
                  <button
                    type="button"
                    className="btn btn-sm btn-outline-secondary ms-1"
                    title="Fit full page and margins"
                    onClick={() => setZoom(1)}
                  >
                    <Icon name="arrows-fullscreen" size={15} />
                    Fit
                  </button>
                </div>
              </div>
            </main>
          </div>
        </div>
      </div>
    </WorkspaceContext>
  );
}
