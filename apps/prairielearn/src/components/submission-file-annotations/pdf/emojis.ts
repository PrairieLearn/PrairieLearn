export const EMOJI_CATALOG = [
  { emoji: '✅', label: 'Correct' },
  { emoji: '❌', label: 'Incorrect' },
  { emoji: '⭐', label: 'Star' },
  { emoji: '👍', label: 'Thumbs up' },
  { emoji: '🎯', label: 'On target' },
  { emoji: '💡', label: 'Idea' },
  { emoji: '🤔', label: 'Thinking' },
  { emoji: '👏', label: 'Applause' },
  { emoji: '🔥', label: 'Excellent' },
  { emoji: '💯', label: 'Hundred' },
  { emoji: '❓', label: 'Question' },
  { emoji: '❤️', label: 'Heart' },
  { emoji: '😊', label: 'Smile' },
  { emoji: '😀', label: 'Happy' },
  { emoji: '😃', label: 'Great' },
  { emoji: '🙂', label: 'Good effort' },
  { emoji: '😎', label: 'Cool' },
  { emoji: '🤩', label: 'Impressive' },
  { emoji: '🥳', label: 'Celebrate' },
  { emoji: '🎉', label: 'Celebration' },
  { emoji: '🏆', label: 'Trophy' },
  { emoji: '🏅', label: 'Medal' },
  { emoji: '✨', label: 'Sparkles' },
  { emoji: '🌟', label: 'Glowing star' },
  { emoji: '💪', label: 'Strong effort' },
  { emoji: '🧠', label: 'Brain' },
  { emoji: '📚', label: 'Books' },
  { emoji: '📖', label: 'Read' },
  { emoji: '📝', label: 'Take notes' },
  { emoji: '✏️', label: 'Pencil' },
  { emoji: '🔍', label: 'Look closer' },
  { emoji: '🧐', label: 'Inspect' },
  { emoji: '⚠️', label: 'Warning' },
  { emoji: '🚩', label: 'Review flag' },
  { emoji: '❗', label: 'Important' },
  { emoji: '‼️', label: 'Pay attention' },
  { emoji: '💭', label: 'Consider' },
  { emoji: '💬', label: 'Comment' },
  { emoji: '🔄', label: 'Try again' },
  { emoji: '🔁', label: 'Repeat' },
  { emoji: '📌', label: 'Remember' },
  { emoji: '📐', label: 'Geometry' },
  { emoji: '🧮', label: 'Check calculation' },
  { emoji: '🔢', label: 'Numbers' },
  { emoji: '➕', label: 'Add' },
  { emoji: '➖', label: 'Subtract' },
  { emoji: '✖️', label: 'Multiply' },
  { emoji: '➗', label: 'Divide' },
  { emoji: '🟢', label: 'Green light' },
  { emoji: '🔴', label: 'Red light' },
  { emoji: '🟡', label: 'Caution' },
  { emoji: '🔵', label: 'Blue' },
  { emoji: '☑️', label: 'Checked' },
  { emoji: '✔️', label: 'Check mark' },
  { emoji: '👀', label: 'Look' },
  { emoji: '🙌', label: 'Well done' },
  { emoji: '🤝', label: 'Teamwork' },
  { emoji: '🙏', label: 'Thank you' },
  { emoji: '🚀', label: 'Progress' },
  { emoji: '🎓', label: 'Learning' },
  { emoji: '🛠️', label: 'Needs work' },
] as const;
const DEFAULT_EMOJIS = EMOJI_CATALOG.slice(0, 12).map(({ emoji }) => emoji);
const ALL_EMOJIS = new Set<string>(EMOJI_CATALOG.map(({ emoji }) => emoji));

function recentEmojisKey(userId: string) {
  return `paperwork:preferences:v1:${encodeURIComponent(userId)}:emojis`;
}

export function recentEmojisWith(emoji: string, current: readonly string[]): string[] {
  return [...new Set([emoji, ...current, ...DEFAULT_EMOJIS])].slice(0, DEFAULT_EMOJIS.length);
}

export function loadRecentEmojis(userId: string): string[] {
  try {
    const stored = localStorage.getItem(recentEmojisKey(userId));
    const saved: unknown = stored && JSON.parse(stored);
    if (Array.isArray(saved)) {
      const valid = saved.filter(
        (emoji): emoji is string => typeof emoji === 'string' && ALL_EMOJIS.has(emoji),
      );
      return [...new Set([...valid, ...DEFAULT_EMOJIS])].slice(0, DEFAULT_EMOJIS.length);
    }
  } catch {
    // Keep the default stamps when browser storage is unavailable or invalid.
  }
  return [...DEFAULT_EMOJIS];
}

export function saveRecentEmojis(userId: string, emojis: string[]) {
  try {
    localStorage.setItem(recentEmojisKey(userId), JSON.stringify(emojis));
  } catch {
    // Stamping still works without browser storage.
  }
}
