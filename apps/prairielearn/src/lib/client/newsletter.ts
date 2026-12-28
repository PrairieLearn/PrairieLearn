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
  try {
    const key = storageKey(userId);
    const timestamp = localStorage.getItem(`${key}:firstSeenAt`);
    const firstSeenAt = timestamp ? Number(timestamp) : null;
    return {
      firstSeenAt: Number.isFinite(firstSeenAt) ? firstSeenAt : null,
      subscribed: localStorage.getItem(key) === 'subscribed',
    };
  } catch {
    // Browsers may block access to storage entirely.
    return { firstSeenAt: null, subscribed: false };
  }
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
