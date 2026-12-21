import { useEffect, useRef, useState, useSyncExternalStore } from 'react';

import {
  dismissNewsletterPromo,
  getNewsletterPromoState,
  subscribeToNewsletter,
  watchNewsletterPromoState,
} from '../lib/client/newsletter.js';

const DISPLAY_TIME_MS = 60_000;

interface NewsletterPromoProps {
  userId: string;
  email: string | null;
  url: string;
  scoutUrl: string;
}

export function NewsletterPromo({ userId, email, url, scoutUrl }: NewsletterPromoProps) {
  const [closed, setClosed] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [pending, setPending] = useState(false);
  const [subscribed, setSubscribed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const recapLinkRef = useRef<HTMLAnchorElement>(null);
  const remainingMsRef = useRef(DISPLAY_TIME_MS);
  const paused = hovered || focused || pending;

  // Hydrate an empty live region so a dismissed card never flashes on screen.
  const eligible = useSyncExternalStore(
    watchNewsletterPromoState,
    () => {
      const state = getNewsletterPromoState(userId);
      return !state.dismissed && !state.subscribed;
    },
    () => false,
  );
  // Keep the confirmation on this page only.
  const visible = !closed && (eligible || subscribed);

  useEffect(() => {
    if (!visible || paused) return;
    const start = performance.now();
    const timer = window.setTimeout(() => setClosed(true), remainingMsRef.current);
    return () => {
      window.clearTimeout(timer);
      remainingMsRef.current -= performance.now() - start;
    };
  }, [visible, paused]);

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
    setSubscribed(true);
  }

  return (
    <div aria-live="polite">
      {visible && (
        <aside
          aria-label="PrairieLearn newsletter"
          className="newsletter-promo"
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
            <button
              type="button"
              className="newsletter-promo-close"
              aria-label="Dismiss"
              onClick={() => {
                setClosed(true);
                void dismissNewsletterPromo(userId);
              }}
            >
              <i className="bi bi-x-lg" aria-hidden="true" />
            </button>
            <div className="newsletter-promo-label">
              {subscribed ? 'Subscribed' : 'New · PrairieLearn newsletter'}
            </div>
            <h2>{subscribed ? "You're on the list!" : 'Your 2026 recap is here'}</h2>
            <p>
              {subscribed
                ? `The next issue goes to ${email}. In the meantime, the 2026 recap is ready to read.`
                : 'Notes in PrairieTest, printable assessments, the new Python autograder and more, in one short read.'}
            </p>
            <div className="newsletter-promo-actions">
              <a ref={recapLinkRef} href={url} target="_blank" rel="noopener noreferrer">
                Read the recap
              </a>
              {!subscribed && email && (
                <button
                  type="button"
                  aria-disabled={pending}
                  aria-busy={pending}
                  onClick={(event) => void subscribe(event.currentTarget)}
                >
                  {pending ? 'Signing up…' : 'Sign me up'}
                </button>
              )}
            </div>
            {error && <div role="alert">{error}</div>}
            {!subscribed && email && (
              <small>About three emails a year to {email}. Unsubscribe anytime.</small>
            )}
          </div>
          <div className="newsletter-promo-track" aria-hidden="true">
            <div
              style={{
                animationDuration: `${DISPLAY_TIME_MS}ms`,
                animationPlayState: paused ? 'paused' : 'running',
              }}
            />
          </div>
        </aside>
      )}
    </div>
  );
}
NewsletterPromo.displayName = 'NewsletterPromo';
