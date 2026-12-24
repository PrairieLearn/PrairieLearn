/**
 * The rubric groups a grader collapsed, kept in the browser so they stay
 * collapsed when moving on to the next submission. Rubric item IDs are unique
 * across questions, so one list covers every question.
 */
const STORAGE_KEY = 'manual_grading_collapsed_rubric_groups';
const CHANGE_EVENT = 'manual-grading-collapsed-rubric-groups-change';

/** Enough for many questions' groups, without letting the list grow forever. */
const MAX_STORED_IDS = 500;

export function parseCollapsedGroupIds(stored: string | null): string[] {
  if (!stored) return [];
  try {
    const parsed: unknown = JSON.parse(stored);
    return Array.isArray(parsed) ? parsed.filter((id) => typeof id === 'string') : [];
  } catch {
    // Treat a corrupted value as nothing collapsed.
    return [];
  }
}

/** Newly collapsed groups go last, so the oldest are dropped first. */
export function toggleCollapsedGroupId(ids: string[], id: string): string[] {
  if (ids.includes(id)) return ids.filter((other) => other !== id);
  return [...ids, id].slice(-MAX_STORED_IDS);
}

export function subscribeToCollapsedGroups(callback: () => void): () => void {
  document.addEventListener(CHANGE_EVENT, callback);
  // Collapsing in another tab updates this one too.
  window.addEventListener('storage', callback);
  return () => {
    document.removeEventListener(CHANGE_EVENT, callback);
    window.removeEventListener('storage', callback);
  };
}

/** The stored string, which stays equal between renders until it changes. */
export function getCollapsedGroupsSnapshot(): string {
  return window.localStorage.getItem(STORAGE_KEY) ?? '';
}

export function toggleStoredCollapsedGroup(id: string): void {
  const next = toggleCollapsedGroupId(parseCollapsedGroupIds(getCollapsedGroupsSnapshot()), id);
  window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  document.dispatchEvent(new Event(CHANGE_EVENT));
}
