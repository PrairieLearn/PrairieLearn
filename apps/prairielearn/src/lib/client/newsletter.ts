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
  let state: string | null;
  try {
    state = localStorage.getItem(storageKey(userId));
  } catch {
    // Browsers may block access to storage entirely.
    state = null;
  }
  return { dismissed: state === 'dismissed', subscribed: state === 'subscribed' };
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
