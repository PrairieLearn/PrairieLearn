import { assert, describe, it } from 'vitest';

import {
  type GradingPanelRubricItem,
  describeSelectionProblem,
  toggleRubricItem,
} from './rubricTree.js';

function item(id: string, extra: Partial<GradingPanelRubricItem> = {}): GradingPanelRubricItem {
  return {
    descriptionRendered: id,
    explanationRendered: '',
    graderNoteRendered: '',
    id,
    isGroup: false,
    keyBinding: null,
    maxSelections: null,
    minSelections: null,
    parentId: null,
    points: 1,
    ...extra,
  };
}

const items = [
  item('correct'),
  item('one', { isGroup: true, points: 0, maxSelections: 1, minSelections: 1 }),
  item('a', { parentId: 'one' }),
  item('b', { parentId: 'one' }),
  item('two', { isGroup: true, points: 0, maxSelections: 2 }),
  item('c', { parentId: 'two' }),
  item('d', { parentId: 'two' }),
  item('e', { parentId: 'two' }),
];

describe('toggleRubricItem', () => {
  it('replaces the selection in a select-one group', () => {
    const selected = toggleRubricItem(items, new Set(['correct', 'a']), 'b', true);
    assert.sameMembers([...selected], ['correct', 'b']);
  });

  it('refuses selections past a group limit', () => {
    const before = new Set(['c', 'd']);
    assert.strictEqual(toggleRubricItem(items, before, 'e', true), before);
    assert.sameMembers([...toggleRubricItem(items, before, 'd', false)], ['c']);
  });
});

describe('describeSelectionProblem', () => {
  it.each([
    [0, 'Not enough items selected'],
    [1, null],
    [2, 'Too many items selected'],
  ])('%s selected in a select-one group', (selectedCount, expected) => {
    assert.equal(
      describeSelectionProblem({ minSelections: 1, maxSelections: 1 }, selectedCount),
      expected,
    );
  });
});
