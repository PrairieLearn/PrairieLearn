import type { GradingPanelRubricData } from '../components/InstanceQuestionGradingPanel.types.js';

export type GradingPanelRubricItem = GradingPanelRubricData['items'][number];

type SelectionRule = NonNullable<GradingPanelRubricItem['selectionRule']>;

/**
 * Describes how a group's selection breaks its rule, or returns null if it
 * doesn't. Groups can be over their limit when the rule changed after grading.
 */
export function describeSelectionProblem(
  rule: SelectionRule | null,
  selectedCount: number,
): string | null {
  if ((rule === 'exactly_one' || rule === 'at_least_one') && selectedCount === 0) {
    return 'Not enough items selected';
  }
  if ((rule === 'up_to_one' || rule === 'exactly_one') && selectedCount > 1) {
    return 'Too many items selected';
  }
  return null;
}

/**
 * Selecting an item in a group that allows only one selection replaces the
 * group's current selection, like a radio button that can still be cleared.
 */
export function toggleRubricItem(
  items: GradingPanelRubricItem[],
  selectedIds: Set<string>,
  id: string,
  selected: boolean,
): Set<string> {
  const next = new Set(selectedIds);
  if (!selected) {
    next.delete(id);
    return next;
  }

  const item = items.find((candidate) => candidate.id === id);
  const parent = items.find((candidate) => candidate.id === item?.parentId);
  if (parent?.selectionRule === 'up_to_one' || parent?.selectionRule === 'exactly_one') {
    for (const sibling of items) {
      if (sibling.parentId === parent.id) next.delete(sibling.id);
    }
  }
  next.add(id);
  return next;
}
