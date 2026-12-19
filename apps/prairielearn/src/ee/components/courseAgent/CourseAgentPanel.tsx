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

// Phones can use the wide navbar in landscape and still need the full screen for chat.
const MOBILE_QUERY = '(width < 768px), (pointer: coarse) and (width <= 1024px)';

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
  const [desktopOpen, setDesktopOpen] = useState(initialOpen);
  const [mobileOpen, setMobileOpen] = useState(false);
  // Keep the picker and its draft mounted after the first open.
  const [hasEverOpened, setHasEverOpened] = useState(initialOpen);
  // Animate only after the user toggles, so a panel restored open on page load doesn't slide in.
  const [animate, setAnimate] = useState(false);
  // The panel is a modal only on narrow screens; the server renders desktop markup.
  const mobile = useSyncExternalStore(subscribeMobile, mobileSnapshot, () => false);
  // A course link followed from chat must land on the destination page on a phone.
  const open = mobile ? mobileOpen : desktopOpen;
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

      if (nextOpen) {
        preloadChat();
        startTransition(() => setHasEverOpened(true));
      }
      if (mobile) {
        setMobileOpen(nextOpen);
      } else {
        setDesktopOpen(nextOpen);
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

  // The keyboard can both shrink and pan the visual viewport without resizing the
  // layout viewport. Keep the full-screen backdrop and inset the chat inside it.
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!mobile || !open || !viewport) return;
    const panel = document.getElementById('course-agent-panel')!;
    const update = () => {
      const hidden =
        viewport.scale === 1
          ? Math.max(0, document.documentElement.clientHeight - viewport.height)
          : 0;
      // Safari can restore the height before clearing the keyboard's pan offset.
      const top = Math.min(hidden, Math.max(0, viewport.offsetTop));
      const bottom = hidden - top;
      panel.style.setProperty('--scout-top', `${top}px`);
      panel.style.setProperty('--scout-bottom', `${bottom}px`);
    };
    update();
    viewport.addEventListener('resize', update);
    viewport.addEventListener('scroll', update);
    window.addEventListener('resize', update);
    return () => {
      viewport.removeEventListener('resize', update);
      viewport.removeEventListener('scroll', update);
      window.removeEventListener('resize', update);
      panel.style.removeProperty('--scout-top');
      panel.style.removeProperty('--scout-bottom');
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
      restoreFocusOptions={{ preventScroll: true }}
      onEscapeKeyDown={(event: KeyboardEvent) => {
        const toggle = mobileModalRef.current?.dialog?.querySelector<HTMLButtonElement>(
          '.dropdown-toggle[aria-expanded="true"]',
        );
        if (!toggle) return;
        event.preventDefault();
        // Bootstrap handles Escape from the toggle and menu. WebKit can leave
        // focus on the dialog after a tap, outside the dropdown's key handler.
        if (
          event.target instanceof Element &&
          !event.target.closest('.dropdown-toggle, .dropdown-menu')
        ) {
          toggle.click();
          toggle.focus({ preventScroll: true });
        }
      }}
      onEnter={(node: HTMLElement) => {
        // This react-bootstrap beta replaces the modal's dialog ref; restore it so focus stays contained.
        if (mobileModalRef.current) mobileModalRef.current.dialog = node;
        // The loading header is replaced when chat loads. Focus the persistent dialog.
        node.focus({ preventScroll: true });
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
