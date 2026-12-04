import { type RefObject, useEffect } from 'react';

const registrations = new Set<{ inputRef: RefObject<HTMLInputElement | null> }>();

function handleKeyDown(event: KeyboardEvent) {
  if (
    event.defaultPrevented ||
    event.shiftKey ||
    event.altKey ||
    event.ctrlKey === event.metaKey ||
    event.key.toLowerCase() !== 'f'
  ) {
    return;
  }

  const input = registrations.values().next().value?.inputRef.current;
  if (!input || document.activeElement === input) return;

  input.focus();
  if (document.activeElement === input) event.preventDefault();
}

export function useTableSearchShortcut(
  inputRef: RefObject<HTMLInputElement | null>,
  enabled = true,
) {
  // Keep one owner so that a second press reaches browser Find even with multiple tables.
  useEffect(() => {
    if (!enabled) return;

    if (registrations.size === 0) document.addEventListener('keydown', handleKeyDown);

    const registration = { inputRef };
    registrations.add(registration);
    return () => {
      registrations.delete(registration);
      if (registrations.size === 0) document.removeEventListener('keydown', handleKeyDown);
    };
  }, [enabled, inputRef]);
}
