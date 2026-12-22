import { useEffect, useEffectEvent, useRef } from 'react';

import { IconButton } from './Icon.js';

export function HistoryButtons({
  onUndo,
  onRedo,
  disabled,
}: {
  onUndo?: () => void;
  onRedo?: () => void;
  disabled?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const keydown = useEffectEvent((event: KeyboardEvent) => {
    if (
      disabled ||
      event.altKey ||
      event.defaultPrevented ||
      !(event.metaKey || event.ctrlKey) ||
      !(event.target instanceof HTMLElement) ||
      event.target.closest('input,textarea,select,[contenteditable="true"]')
    ) {
      return;
    }
    const key = event.key.toLowerCase();
    if (key !== 'z' && key !== 'y') return;
    event.preventDefault();
    if (key === 'y' || event.shiftKey) onRedo?.();
    else onUndo?.();
  });

  // Both editors stay mounted. Only handle shortcuts inside this toolbar's editor.
  useEffect(() => {
    const editor = ref.current!.closest<HTMLElement>('.submission-file-annotation-editor')!;
    editor.addEventListener('keydown', keydown);
    return () => editor.removeEventListener('keydown', keydown);
  }, []);

  return (
    <div ref={ref} className="d-flex gap-1">
      <IconButton
        icon="arrow-counterclockwise"
        size={20}
        title="Undo (Ctrl+Z / ⌘Z)"
        label="Undo"
        disabled={!onUndo || disabled}
        onClick={onUndo}
      />
      <IconButton
        icon="arrow-clockwise"
        size={20}
        title="Redo (Ctrl+Shift+Z / ⇧⌘Z)"
        label="Redo"
        disabled={!onRedo || disabled}
        onClick={onRedo}
      />
    </div>
  );
}
