import clsx from 'clsx';
import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore } from 'react';
import { Button } from 'react-bootstrap';

import { OverlayTrigger } from '@prairielearn/ui';

import {
  dismissNewsletterPromo,
  getNewsletterPromoState,
  markPromoSeen,
  subscribeToNewsletter,
  watchNewsletterPromoState,
} from '../lib/client/newsletter.js';

const DISPLAY_TIME_MS = 60_000;
const DAY_MS = 24 * 60 * 60 * 1000;

interface NewsletterPromoProps {
  userId: string;
  email: string | null;
  url: string;
  scoutUrl: string;
  durationDays: number;
}

export function NewsletterPromo(props: NewsletterPromoProps) {
  const { userId, durationDays } = props;
  const [closed, setClosed] = useState(false);
  const [subscribed, setSubscribed] = useState(false);

  // Start with an empty live region. Only mount the controls once the browser
  // has checked the account's saved preference, including changes in other tabs.
  const eligible = useSyncExternalStore(
    watchNewsletterPromoState,
    () => {
      const { firstSeenAt, dismissed, subscribed } = getNewsletterPromoState(userId);
      return (
        !dismissed &&
        !subscribed &&
        (firstSeenAt === null || Date.now() < firstSeenAt + durationDays * DAY_MS)
      );
    },
    () => false,
  );
  const visible = !closed && (eligible || subscribed);

  // Expire even on a page left open across the deadline. Recheck long delays
  // in chunks below the browser's signed 32-bit timeout limit.
  useEffect(() => {
    if (!visible) return;
    const expiresAt = markPromoSeen(userId) + durationDays * DAY_MS;
    const delay = () => Math.min(expiresAt - Date.now(), 2_147_483_647);
    let timer = window.setTimeout(checkExpiry, delay());
    function checkExpiry() {
      if (Date.now() >= expiresAt) setClosed(true);
      else timer = window.setTimeout(checkExpiry, delay());
    }
    return () => window.clearTimeout(timer);
  }, [userId, durationDays, visible]);

  return (
    <div aria-live="polite">
      {visible && (
        <ReviewPromo
          {...props}
          subscribed={subscribed}
          onSubscribed={() => setSubscribed(true)}
          onClose={() => setClosed(true)}
        />
      )}
    </div>
  );
}
NewsletterPromo.displayName = 'NewsletterPromo';

function ReviewPromo({
  userId,
  email,
  url,
  scoutUrl,
  subscribed,
  onSubscribed,
  onClose,
}: NewsletterPromoProps & {
  subscribed: boolean;
  onSubscribed: () => void;
  onClose: () => void;
}) {
  // Capture the initial view once, before markPromoSeen records this impression.
  const [view, setView] = useState<'first' | 'minimized' | 'reopened'>(() =>
    getNewsletterPromoState(userId).hasSeenExpanded ? 'minimized' : 'first',
  );
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const cardRef = useRef<HTMLElement>(null);
  const recapLinkRef = useRef<HTMLAnchorElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const tabRef = useRef<HTMLButtonElement>(null);
  const moveFocusRef = useRef(false);
  const remainingMsRef = useRef(DISPLAY_TIME_MS);
  const tooltipId = useId();
  const timed = view === 'first' && !subscribed;
  const paused = hovered || focused || pending;
  const minimized = view === 'minimized' && !subscribed;

  // A history restore can reuse the old document, including its open card.
  useEffect(() => {
    function onPageShow(event: PageTransitionEvent) {
      if (!event.persisted) return;
      if (subscribed) onClose();
      else setView('minimized');
    }
    window.addEventListener('pageshow', onPageShow);
    return () => window.removeEventListener('pageshow', onPageShow);
  }, [onClose, subscribed]);

  const minimize = useCallback(() => {
    const card = cardRef.current;
    if (!card || card.inert) return;
    const finish = () => {
      // The user may have focused a control elsewhere during the animation.
      moveFocusRef.current =
        document.activeElement === document.body || card.contains(document.activeElement);
      setView('minimized');
    };
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      finish();
      return;
    }
    card.inert = true;
    const animation = card.animate(
      { transform: ['none', 'translate(8px, 8px) scale(0.16)'], opacity: [1, 0] },
      { duration: 250, easing: 'ease-in', fill: 'forwards' },
    );
    animation.onfinish = finish;
  }, []);

  // Skip initial page loads and avoid interrupting another control on timeout.
  useEffect(() => {
    if (!moveFocusRef.current) return;
    moveFocusRef.current = false;
    const target = minimized ? tabRef.current : headingRef.current;
    target?.focus({ preventScroll: true });
  }, [minimized]);

  // Preserve the unused portion of the first minute across overlapping pauses.
  useEffect(() => {
    if (!timed || paused) return;
    const start = performance.now();
    const timer = window.setTimeout(minimize, remainingMsRef.current);
    return () => {
      window.clearTimeout(timer);
      remainingMsRef.current -= performance.now() - start;
    };
  }, [timed, paused, minimize]);

  async function subscribe(button: HTMLButtonElement) {
    if (pending) return;
    setPending(true);
    setError(null);
    const result = await subscribeToNewsletter(userId);
    setPending(false);
    if (!result.success) {
      setError(result.error);
      return;
    }

    // Keep keyboard focus inside the card when the signup button disappears.
    if (document.activeElement === button) recapLinkRef.current?.focus({ preventScroll: true });
    onSubscribed();
  }

  if (minimized) {
    return (
      <div className="newsletter-promo-tab">
        <OverlayTrigger
          placement="top"
          offset={[0, 20]}
          tooltip={{ body: '2026 in review', props: { id: tooltipId } }}
        >
          <Button
            ref={tabRef}
            variant="link"
            className="newsletter-promo-open"
            aria-label="Open 2026 in review"
            onClick={() => {
              moveFocusRef.current = true;
              setView('reopened');
            }}
          >
            <img src={scoutUrl} width="40" height="40" alt="" />
          </Button>
        </OverlayTrigger>
        <Button
          variant="link"
          className="newsletter-promo-dismiss"
          aria-label="Don't show again"
          onClick={() => {
            onClose();
            void dismissNewsletterPromo(userId);
          }}
        >
          <i className="bi bi-x-lg" aria-hidden="true" />
        </Button>
      </div>
    );
  }

  return (
    <aside
      ref={cardRef}
      aria-label="PrairieLearn 2026 in review"
      className={clsx('newsletter-promo', { 'newsletter-promo-first': timed })}
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => setHovered(false)}
      onFocusCapture={() => setFocused(true)}
      onBlurCapture={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false);
      }}
    >
      {/* TODO: Replace the Scout head placeholder and CSS paws with Scout_Overhang. */}
      <div className="newsletter-promo-scout" aria-hidden="true">
        <img src={scoutUrl} width="92" height="92" alt="" />
      </div>
      <div className="newsletter-promo-content">
        <Button
          variant="link"
          className="newsletter-promo-close"
          aria-label="Minimize"
          disabled={pending}
          onClick={subscribed ? onClose : minimize}
        >
          <i className="bi bi-x-lg" aria-hidden="true" />
        </Button>
        <div className="newsletter-promo-label">{subscribed ? 'Subscribed' : 'New'}</div>
        <h2 ref={headingRef} tabIndex={-1}>
          {subscribed ? "You're on the list!" : 'PrairieLearn 2026 in review'}
        </h2>
        <p>
          {subscribed
            ? `Future updates will go to ${email}.`
            : 'Notes in PrairieTest, printable assessments, the new Python autograder and more: everything we shipped this year, in one short read.'}
        </p>
        <div className="newsletter-promo-actions">
          <a ref={recapLinkRef} href={url} target="_blank" rel="noopener noreferrer">
            See 2026 in review
          </a>
          {!subscribed && email && (
            <Button
              variant="light"
              aria-disabled={pending}
              aria-busy={pending}
              onClick={(event) => void subscribe(event.currentTarget)}
            >
              {pending ? 'Signing up…' : 'Send me future updates'}
            </Button>
          )}
        </div>
        {error && <div role="alert">{error}</div>}
        {!subscribed && email && (
          <small>About three emails a year to {email}. Unsubscribe anytime.</small>
        )}
      </div>
      {timed && (
        <div className="newsletter-promo-track" aria-hidden="true">
          <div
            style={{
              animationDuration: `${DISPLAY_TIME_MS}ms`,
              animationPlayState: paused ? 'paused' : 'running',
            }}
          />
        </div>
      )}
    </aside>
  );
}
