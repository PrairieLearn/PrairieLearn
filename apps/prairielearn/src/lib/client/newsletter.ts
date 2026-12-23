// TODO: Replace this development-only stub with account preferences and an
// authenticated opt-in. Never save an email address or a consent record here.
function storageKey(userId: string) {
  return `pl:newsletter-promo:${userId}`;
}

// Recheck preferences if another tab changes them or a cached page is restored.
export function watchNewsletterPromoState(onChange: () => void) {
  window.addEventListener('storage', onChange);
  window.addEventListener('pageshow', onChange);
  return () => {
    window.removeEventListener('storage', onChange);
    window.removeEventListener('pageshow', onChange);
  };
}

export function getNewsletterPromoState(userId: string) {
  let state: string | null = null;
  let firstSeenAt: number | null = null;
  try {
    state = localStorage.getItem(storageKey(userId));
    const timestamp = localStorage.getItem(`${storageKey(userId)}:firstSeenAt`);
    if (timestamp && Number.isFinite(Number(timestamp))) firstSeenAt = Number(timestamp);
  } catch {
    // Browsers may block access to storage entirely.
  }
  return {
    firstSeenAt,
    hasSeenExpanded: firstSeenAt !== null,
    dismissed: state === 'dismissed',
    subscribed: state === 'subscribed',
  };
}

export function markPromoSeen(userId: string) {
  const { firstSeenAt } = getNewsletterPromoState(userId);
  if (firstSeenAt !== null) return firstSeenAt;

  const now = Date.now();
  try {
    localStorage.setItem(`${storageKey(userId)}:firstSeenAt`, String(now));
  } catch {
    // In private contexts the timestamp may only last for this page view.
  }
  return now;
}

export async function dismissNewsletterPromo(userId: string): Promise<void> {
  try {
    if (!getNewsletterPromoState(userId).subscribed) {
      localStorage.setItem(storageKey(userId), 'dismissed');
    }
  } catch {
    // The close button still works for this page view if storage is blocked.
  }
}

export async function subscribeToNewsletter(
  userId: string,
): Promise<{ success: true } | { success: false; error: string }> {
  await new Promise((resolve) => setTimeout(resolve, 500));
  try {
    localStorage.setItem(storageKey(userId), 'subscribed');
    return { success: true };
  } catch {
    return { success: false, error: 'We couldn’t sign you up. Please try again.' };
  }
}
