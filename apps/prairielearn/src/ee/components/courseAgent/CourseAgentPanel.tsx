import clsx from 'clsx';
import {
  type ComponentRef,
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

import { ScoutIcon } from './ScoutIcon.js';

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

function ChatLoadError() {
  return (
    <Alert variant="danger" className="m-3">
      Could not load Scout. Reload this page to try again.
    </Alert>
  );
}

function ChatLoading() {
  return (
    <div className="d-flex flex-grow-1 justify-content-center align-items-center">
      <Spinner animation="border" size="sm" role="status">
        <span className="visually-hidden">Loading Scout</span>
      </Spinner>
    </div>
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
  const [mobileLauncher] = useState(() =>
    typeof document === 'undefined'
      ? null
      : document.getElementById('course-agent-mobile-launcher'),
  );
  // Keep server markup during hydration, then reveal the lazy chat without delaying its ready state.
  useEffect(() => {
    startTransition(() => setHydrated(true));
  }, []);
  const [open, setOpen] = useState(initialOpen);
  // Keep the picker and its draft mounted after the first open.
  const [hasEverOpened, setHasEverOpened] = useState(initialOpen);
  // Animate only after the user toggles, so a panel restored open on page load doesn't slide in.
  const [animate, setAnimate] = useState(false);
  // The panel is a modal only on narrow screens; the server renders desktop markup.
  const mobile = useSyncExternalStore(subscribeMobile, mobileSnapshot, () => false);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const mobileModalRef = useRef<ComponentRef<typeof Offcanvas>>(null);
  const [headerTitleContainer, setHeaderTitleContainer] = useState<HTMLDivElement | null>(null);
  const [headerActionsContainer, setHeaderActionsContainer] = useState<HTMLDivElement | null>(null);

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
      setOpen(nextOpen);
      if (nextOpen) {
        preloadChat();
        startTransition(() => setHasEverOpened(true));
      }
      saveOpenState(nextOpen);
      requestAnimationFrame(() => {
        // The panel is rendered at the end of the page, far from the navbar launcher in tab order.
        if (nextOpen) document.getElementById('course-agent-panel')?.focus();
        else if (!mobile) toggleRef.current?.focus();
      });
    },
    [mobile],
  );

  const closePanel = useCallback(() => changeOpen(false), [changeOpen]);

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
      <div className="d-flex align-items-center justify-content-between gap-2 border-bottom px-3 py-2 flex-shrink-0">
        <div className="d-flex align-items-center gap-2 flex-grow-1" style={{ minWidth: 0 }}>
          <Button
            variant="link"
            size="sm"
            className="course-agent-header-btn text-body-secondary text-decoration-none flex-shrink-0"
            aria-label="Close Scout"
            onClick={closePanel}
          >
            <i className="bi bi-x-lg" aria-hidden="true" />
          </Button>
          <h2 className="h6 mb-0 flex-shrink-0">Scout</h2>
          <div
            ref={setHeaderTitleContainer}
            className="d-flex align-items-center gap-2 flex-grow-1"
            style={{ minWidth: 0 }}
          />
        </div>
        <div
          ref={setHeaderActionsContainer}
          className="d-flex align-items-center gap-1 flex-shrink-0"
        />
      </div>
      {/* Keep the boundary mounted so the first open avoids Suspense's fallback delay. */}
      <Suspense fallback={<ChatLoading />}>
        {hasEverOpened && hydrated ? (
          <LazyCourseAgentChat
            courseId={courseId}
            courseShortName={courseShortName}
            authnUserId={authnUserId}
            trpcCsrfToken={trpcCsrfToken}
            chatCsrfToken={chatCsrfToken}
            active={open}
            showConversationStats={showConversationStats}
            headerTitleContainer={headerTitleContainer}
            headerActionsContainer={headerActionsContainer}
          />
        ) : (
          <ChatLoading />
        )}
      </Suspense>
    </Offcanvas>
  );

  const launcherButtonProps = {
    ref: toggleRef,
    'aria-expanded': open,
    'aria-controls': 'course-agent-panel',
    onPointerEnter: preloadChat,
    onFocus: preloadChat,
    onClick: () => changeOpen(!open),
  };
  const launcher = mobile ? (
    <button
      type="button"
      className={clsx(
        'course-agent-launcher navbar-toggler d-inline-flex align-items-center justify-content-center',
        open && 'active',
      )}
      aria-label="Ask Scout"
      {...launcherButtonProps}
    >
      <ScoutIcon size={20} />
    </button>
  ) : (
    <Button
      className="course-agent-launcher text-nowrap"
      variant="outline-light"
      active={open}
      size="sm"
      {...launcherButtonProps}
    >
      Ask Scout
    </Button>
  );

  return (
    <>
      {hydrated && mobile && mobileLauncher ? createPortal(launcher, mobileLauncher) : launcher}
      {/* Keep the panel outside the navbar's navigation landmark and stacking context. */}
      {hydrated ? createPortal(panel, document.body) : panel}
    </>
  );
}

CourseAgentPanel.displayName = 'CourseAgentPanel';
