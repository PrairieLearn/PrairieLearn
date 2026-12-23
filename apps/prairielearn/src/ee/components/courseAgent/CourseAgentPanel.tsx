import clsx from 'clsx';
import {
  type ComponentRef,
  type ReactNode,
  Suspense,
  lazy,
  startTransition,
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { Alert, Button, Offcanvas, Spinner } from 'react-bootstrap';
import { createPortal } from 'react-dom';

import { CourseAgentHeader } from './CourseAgentHeader.js';

const MOBILE_QUERY = '(max-width: 767.98px)';

function loadChat() {
  return import('./CourseAgentChat.js');
}

function preloadChat() {
  // Failed speculative loads are reported when the panel is opened.
  void loadChat().catch(() => {});
}

const LazyCourseAgentChat = lazy(() =>
  loadChat().then(
    ({ CourseAgentChat }) => ({ default: CourseAgentChat }),
    () => ({ default: ChatLoadError }),
  ),
);

function PanelPlaceholder({ onClose, children }: { onClose: () => void; children: ReactNode }) {
  return (
    <>
      <CourseAgentHeader onClose={onClose} />
      {children}
    </>
  );
}

function ChatLoadError({ onClose }: { onClose: () => void }) {
  return (
    <PanelPlaceholder onClose={onClose}>
      <Alert variant="danger" className="m-3">
        Could not load Scout. Reload this page to try again.
      </Alert>
    </PanelPlaceholder>
  );
}

function ChatLoading({ onClose }: { onClose: () => void }) {
  return (
    <PanelPlaceholder onClose={onClose}>
      <div className="d-flex flex-grow-1 justify-content-center align-items-center">
        <Spinner animation="border" size="sm" role="status">
          <span className="visually-hidden">Loading Scout</span>
        </Spinner>
      </div>
    </PanelPlaceholder>
  );
}

function subscribeMobile(onChange: () => void) {
  const query = window.matchMedia(MOBILE_QUERY);
  query.addEventListener('change', onChange);
  return () => query.removeEventListener('change', onChange);
}

function mobileSnapshot() {
  return window.matchMedia(MOBILE_QUERY).matches;
}

function saveOpenState(open: boolean) {
  // Best effort: the panel still works if the preference can't be saved.
  void fetch('/pl/course_agent/panel_settings', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ open }),
  }).catch(() => {});
}

export function CourseAgentPanel({
  courseId,
  courseShortName,
  authnUserId,
  trpcCsrfToken,
  chatCsrfToken,
  initialOpen,
  showConversationStats,
}: {
  courseId: string;
  courseShortName: string | null;
  authnUserId: string;
  trpcCsrfToken: string;
  chatCsrfToken: string;
  initialOpen: boolean;
  showConversationStats: boolean;
}) {
  const [hydrated, setHydrated] = useState(false);
  // Keep server markup during hydration, then reveal the lazy chat without delaying its ready state.
  useEffect(() => {
    startTransition(() => setHydrated(true));
  }, []);
  // Keep the picker and its draft mounted after the first open.
  const [hasEverOpened, setHasEverOpened] = useState(initialOpen);
  // Animate only after the user toggles, so a panel restored open on page load doesn't slide in.
  const [animate, setAnimate] = useState(false);
  // The panel is a modal only on narrow screens; the server renders desktop markup.
  const mobile = useSyncExternalStore(subscribeMobile, mobileSnapshot, () => false);
  const [toggledOpen, setToggledOpen] = useState<boolean | null>(null);
  // On a phone Scout covers the page, so a new page starts with it closed.
  const open = toggledOpen ?? (initialOpen && !mobile);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const mobileModalRef = useRef<ComponentRef<typeof Offcanvas>>(null);

  // Keeps the desktop panel below the navbar, whose height can change as it wraps.
  useEffect(() => {
    const navbar = document.querySelector('.app-top-nav');
    if (!navbar) return;
    const updateTop = () =>
      document.documentElement.style.setProperty(
        '--course-agent-top',
        `${navbar.getBoundingClientRect().bottom}px`,
      );
    const observer = new ResizeObserver(updateTop);
    observer.observe(navbar);
    updateTop();
    return () => {
      observer.disconnect();
      document.documentElement.style.removeProperty('--course-agent-top');
    };
  }, []);

  const changeOpen = useCallback(
    (nextOpen: boolean) => {
      setAnimate(true);
      setToggledOpen(nextOpen);
      if (nextOpen) {
        preloadChat();
        startTransition(() => setHasEverOpened(true));
      }
      if (!mobile) {
        saveOpenState(nextOpen);
        requestAnimationFrame(() => {
          // The panel is rendered at the end of the page, far from the navbar launcher in tab order.
          if (nextOpen) document.getElementById('course-agent-panel')?.focus();
          else toggleRef.current?.focus();
        });
      }
    },
    [mobile],
  );

  const closePanel = useCallback(() => changeOpen(false), [changeOpen]);

  // Wire up the SSR mobile launcher button so mobile renders without waiting for hydration.
  useEffect(() => {
    const mobileLauncher = document.getElementById('course-agent-mobile-launcher');
    if (!mobileLauncher) return;
    mobileLauncher.setAttribute('aria-expanded', String(open));
    const onClick = () => changeOpen(!open);
    mobileLauncher.addEventListener('click', onClick);
    mobileLauncher.addEventListener('pointerenter', preloadChat);
    mobileLauncher.addEventListener('focus', preloadChat);
    return () => {
      mobileLauncher.removeEventListener('click', onClick);
      mobileLauncher.removeEventListener('pointerenter', preloadChat);
      mobileLauncher.removeEventListener('focus', preloadChat);
    };
  }, [open, changeOpen]);

  // The phone keyboard covers and scrolls the page without resizing it, so fit Scout to what is
  // still visible.
  useEffect(() => {
    const viewport = window.visualViewport;
    const element = document.getElementById('course-agent-panel');
    if (!mobile || !open || !viewport || !element) return;
    const update = () => {
      // Pinch zoom also shrinks the visible area, but should not move Scout.
      const covered =
        viewport.scale === 1 ? Math.max(0, element.offsetHeight - viewport.height) : 0;
      // Safari can report an old offset after the keyboard closes.
      const top = Math.min(covered, Math.max(0, viewport.offsetTop));
      element.style.setProperty('--course-agent-covered-top', `${top}px`);
      element.style.setProperty('--course-agent-covered-bottom', `${covered - top}px`);
    };
    update();
    viewport.addEventListener('resize', update);
    viewport.addEventListener('scroll', update);
    return () => {
      viewport.removeEventListener('resize', update);
      viewport.removeEventListener('scroll', update);
    };
  }, [mobile, open, hydrated]);

  const panel = (
    <Offcanvas
      ref={mobileModalRef}
      id="course-agent-panel"
      bsPrefix="course-agent-overlay"
      show={open && mobile}
      backdrop={false}
      role={mobile ? 'dialog' : 'complementary'}
      aria-modal={mobile && open ? true : undefined}
      aria-label="Scout"
      data-open={open}
      inert={!open}
      aria-hidden={!open}
      className={clsx('course-agent-panel', animate && 'course-agent-panel-animate')}
      onEnter={(node: HTMLElement) => {
        // This react-bootstrap beta replaces the modal's dialog ref; restore it so focus stays contained.
        if (mobileModalRef.current) mobileModalRef.current.dialog = node;
      }}
      onHide={closePanel}
    >
      {/* Keep the boundary mounted so the first open avoids Suspense's fallback delay. */}
      <Suspense fallback={<ChatLoading onClose={closePanel} />}>
        {hasEverOpened && hydrated ? (
          <LazyCourseAgentChat
            courseId={courseId}
            courseShortName={courseShortName}
            authnUserId={authnUserId}
            trpcCsrfToken={trpcCsrfToken}
            chatCsrfToken={chatCsrfToken}
            active={open}
            showConversationStats={showConversationStats}
            onClose={closePanel}
          />
        ) : (
          <ChatLoading onClose={closePanel} />
        )}
      </Suspense>
    </Offcanvas>
  );

  return (
    <>
      <Button
        ref={toggleRef}
        className="course-agent-launcher text-nowrap"
        variant="outline-light"
        active={open}
        size="sm"
        aria-expanded={open}
        aria-controls="course-agent-panel"
        onPointerEnter={preloadChat}
        onFocus={preloadChat}
        onClick={() => changeOpen(!open)}
      >
        Ask Scout
      </Button>
      {/* Keep the panel outside the navbar's navigation landmark and stacking context. */}
      {hydrated ? createPortal(panel, document.body) : panel}
    </>
  );
}

CourseAgentPanel.displayName = 'CourseAgentPanel';
