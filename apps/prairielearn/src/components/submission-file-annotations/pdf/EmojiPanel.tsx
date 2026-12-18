import clsx from 'clsx';
import { useId, useState } from 'react';
import { ToggleButton, ToggleButtonGroup } from 'react-bootstrap';

import { EMOJI_SIZES, type EmojiStampSettings } from './editor-tools.js';
import { EMOJI_CATALOG, loadRecentEmojis, recentEmojisWith, saveRecentEmojis } from './emojis.js';

export function EmojiPanel({
  userId,
  stamp,
  onChange,
  onChoose,
}: {
  userId: string;
  stamp: EmojiStampSettings;
  onChange: (stamp: EmojiStampSettings) => void;
  onChoose: () => void;
}) {
  const pickerId = useId();
  const [recent, setRecent] = useState(() => loadRecentEmojis(userId));
  const [query, setQuery] = useState('');

  function choose(emoji: string) {
    const next = recentEmojisWith(emoji, recent);
    setRecent(next);
    saveRecentEmojis(userId, next);
    onChange({ ...stamp, text: emoji });
    onChoose();
  }

  const search = query.trim().toLowerCase();
  const choices = [
    ...recent.map((emoji) => EMOJI_CATALOG.find((item) => item.emoji === emoji)!),
    ...EMOJI_CATALOG.filter(({ emoji }) => !recent.includes(emoji)),
  ].filter(({ emoji, label }) => label.toLowerCase().includes(search) || emoji.includes(search));

  return (
    <section aria-label="Emoji stamps">
      <label className="visually-hidden" htmlFor={pickerId}>
        Search emojis
      </label>
      <input
        id={pickerId}
        type="search"
        className="form-control form-control-sm"
        placeholder="Search emojis…"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
      />
      <p className="small text-body-secondary mt-1 mb-2">Recent stamps appear first.</p>
      <div className="emoji-picker-grid d-grid overflow-y-auto p-1">
        {choices.map(({ emoji, label }) => (
          <button
            key={emoji}
            type="button"
            className={clsx('btn btn-sm fs-4 py-1 px-0', stamp.text === emoji && 'btn-primary')}
            aria-label={`Stamp ${emoji} (${label})`}
            aria-pressed={stamp.text === emoji}
            title={label}
            onClick={() => choose(emoji)}
          >
            {emoji}
          </button>
        ))}
      </div>
      {!choices.length && <p className="small text-body-secondary mt-1">No matching emojis.</p>}
      <div id={`${pickerId}-size-label`} className="field-label mb-1 mt-2">
        Emoji size
      </div>
      <ToggleButtonGroup
        type="radio"
        role="radiogroup"
        aria-labelledby={`${pickerId}-size-label`}
        name={`${pickerId}-size`}
        value={stamp.scale}
        size="sm"
        className="w-100"
        onChange={(scale: number) => onChange({ ...stamp, scale })}
      >
        {Object.entries(EMOJI_SIZES).map(([label, scale]) => (
          <ToggleButton
            key={label}
            id={`${pickerId}-${label}`}
            value={scale}
            variant="outline-secondary"
          >
            {label}
          </ToggleButton>
        ))}
      </ToggleButtonGroup>
    </section>
  );
}
