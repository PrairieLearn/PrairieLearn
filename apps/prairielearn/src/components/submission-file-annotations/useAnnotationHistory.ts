import { useRef, useState } from 'react';

import type { DraftDocument } from '../../lib/submission-file-annotations/changes.js';

const MAX_UNDO_STEPS = 80;

export function useAnnotationHistory<T extends DraftDocument>(
  initial: T,
  onChange: (document: T) => void,
) {
  const [history, setHistory] = useState(() => ({ snapshots: [initial], index: 0 }));
  // Several edits can land before the next render. Apply each to the latest snapshot.
  const historyRef = useRef(history);

  function apply(snapshots: T[], index: number) {
    historyRef.current = { snapshots, index };
    setHistory(historyRef.current);
    onChange(snapshots[index]);
  }

  function commit(edit: T | ((current: T) => T)) {
    const { snapshots, index } = historyRef.current;
    const document = snapshots[index];
    const next = typeof edit === 'function' ? edit(document) : edit;
    if (next === document) return;
    // Editing after undo discards the redo portion of the history.
    const past = snapshots.slice(Math.max(0, index + 1 - MAX_UNDO_STEPS), index + 1);
    apply([...past, next], past.length);
  }

  function move(direction: -1 | 1) {
    const { snapshots, index } = historyRef.current;
    if (snapshots[index + direction]) apply(snapshots, index + direction);
  }

  return {
    document: history.snapshots[history.index],
    commit,
    undo: () => move(-1),
    redo: () => move(1),
    canUndo: history.index > 0,
    canRedo: history.index < history.snapshots.length - 1,
  };
}
