import clsx from 'clsx';
import {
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
import { Alert, Button, Spinner } from 'react-bootstrap';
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
  // Mobile navigation always lands on the destination page, even if desktop Scout is pinned.
  const mobile = useSyncExternalStore(subscribeMobile, mobileSnapshot, () => false);
  const [desktopOpen, setDesktopOpen] = useState(initialOpen);
  const [mobileOpen, setMobileOpen] = useState(false);
  const open = mobile ? mobileOpen : desktopOpen;
  // Keep the picker and its draft mounted after the first open.
  const [hasEverOpened, setHasEverOpened] = useState(initialOpen);
  // Animate only after the user toggles, so a panel restored open on page load doesn't slide in.
  const [animate, setAnimate] = useState(false);
  const toggleRef = useRef<HTMLButtonElement>(null);

  // Keep Scout below the navbar even when it wraps.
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
      if (mobile) {
        setMobileOpen(nextOpen);
      } else {
        setDesktopOpen(nextOpen);
        saveOpenState(nextOpen);
      }
      if (nextOpen) {
        preloadChat();
        startTransition(() => setHasEverOpened(true));
      }
      requestAnimationFrame(() => {
        // The panel is rendered at the end of the page, far from the launcher in tab order.
        if (nextOpen) document.getElementById('course-agent-panel')?.focus();
        else if (mobile) document.getElementById('course-agent-mobile-launcher')?.focus();
        else toggleRef.current?.focus();
      });
    },
    [mobile],
  );

  const closePanel = useCallback(() => changeOpen(false), [changeOpen]);

  // Scout and the two mobile navigation menus share the space below the navbar.
  useEffect(() => {
    if (!mobile) return;
    const launcher = document.getElementById('course-agent-mobile-launcher');
    if (!launcher) return;
    const sideToggle = document.getElementById('side-nav-mobile-toggler');
    const courseToggle = document.getElementById('course-nav-toggler');
    const courseNav = document.getElementById('course-nav');
    const closeForMenu = () => setMobileOpen(false);
    // Bootstrap ignores toggle clicks while the menu is expanding.
    const closeCourseNav = () => {
      courseToggle?.removeEventListener('click', closeForMenu);
      courseToggle?.click();
      courseToggle?.addEventListener('click', closeForMenu);
    };
    const toggle = () => {
      if (document.querySelector('.side-nav-enabled:not(.mobile-collapsed)')) sideToggle?.click();
      if (courseNav?.classList.contains('show')) closeCourseNav();
      changeOpen(!mobileOpen);
    };
    if (mobileOpen) courseNav?.addEventListener('shown.bs.collapse', closeCourseNav);
    launcher.setAttribute('aria-expanded', String(mobileOpen));
    launcher.addEventListener('click', toggle);
    launcher.addEventListener('pointerenter', preloadChat);
    launcher.addEventListener('focus', preloadChat);
    sideToggle?.addEventListener('click', closeForMenu);
    courseToggle?.addEventListener('click', closeForMenu);
    return () => {
      courseNav?.removeEventListener('shown.bs.collapse', closeCourseNav);
      launcher.removeEventListener('click', toggle);
      launcher.removeEventListener('pointerenter', preloadChat);
      launcher.removeEventListener('focus', preloadChat);
      sideToggle?.removeEventListener('click', closeForMenu);
      courseToggle?.removeEventListener('click', closeForMenu);
    };
  }, [mobile, mobileOpen, changeOpen]);

  // Let menus and dialogs handle Escape before dismissing the mobile panel.
  useEffect(() => {
    if (!mobile || !mobileOpen) return;
    function handleEscape(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (event.target instanceof Element && event.target.closest('#course-agent-panel')) {
        closePanel();
      }
    }
    window.addEventListener('keydown', handleEscape);
    return () => window.removeEventListener('keydown', handleEscape);
  }, [mobile, mobileOpen, closePanel]);

  // Keep covered content out of the tab order while leaving navigation accessible.
  useEffect(() => {
    if (!mobile || !mobileOpen) return;
    const content = document.querySelectorAll<HTMLElement>(
      ':is(.app-main, main#content, .app-side-nav, #course-nav):not([inert])',
    );
    for (const element of content) element.inert = true;
    return () => {
      for (const element of content) element.inert = false;
    };
  }, [mobile, mobileOpen]);

  const panel = (
    <aside
      id="course-agent-panel"
      tabIndex={-1}
      aria-label="Scout"
      data-open={open}
      data-mobile-open={mobileOpen}
      inert={!open}
      aria-hidden={!open}
      className={clsx('course-agent-panel', animate && 'course-agent-panel-animate')}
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
    </aside>
  );

  return (
    <>
      <Button
        ref={toggleRef}
        className="course-agent-launcher text-nowrap fw-normal"
        variant="light"
        active={open}
        size="sm"
        aria-expanded={open}
        aria-controls="course-agent-panel"
        onPointerEnter={preloadChat}
        onFocus={preloadChat}
        onClick={() => changeOpen(!open)}
      >
        <i className="bi bi-stars me-1" aria-hidden="true" />
        Ask Scout
      </Button>
      {/* Keep the panel outside the navbar's navigation landmark and stacking context. */}
      {hydrated ? createPortal(panel, document.body) : panel}
    </>
  );
}

CourseAgentPanel.displayName = 'CourseAgentPanel';
