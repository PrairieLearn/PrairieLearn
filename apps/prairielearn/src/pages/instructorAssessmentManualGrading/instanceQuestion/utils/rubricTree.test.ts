import { assert, describe, it } from 'vitest';

import {
  type GradingPanelRubricItem,
  buildRubricTree,
  describeSelectionProblem,
  hasOverLimitGroup,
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
    parentId: null,
    points: 1,
    selectionRule: null,
    ...extra,
  };
}

const items = [
  item('correct'),
  item('one', { isGroup: true, points: 0, selectionRule: 'exactly_one' }),
  item('a', { parentId: 'one' }),
  item('b', { parentId: 'one' }),
  item('two', { isGroup: true, points: 0, selectionRule: 'at_least_one' }),
  item('c', { parentId: 'two' }),
  item('d', { parentId: 'two' }),
  item('e', { parentId: 'two' }),
];

describe('buildRubricTree', () => {
  it('nests items under their groups in order', () => {
    const tree = buildRubricTree(items);
    assert.deepEqual(
      tree.map((node) => [node.item.id, node.children.map((child) => child.item.id)]),
      [
        ['correct', []],
        ['one', ['a', 'b']],
        ['two', ['c', 'd', 'e']],
      ],
    );
  });
});

describe('toggleRubricItem', () => {
  it('replaces the selection in a select-one group', () => {
    const selected = toggleRubricItem(items, new Set(['correct', 'a']), 'b', true);
    assert.sameMembers([...selected], ['correct', 'b']);
  });

  it('allows any number of selections in other groups', () => {
    const selected = toggleRubricItem(items, new Set(['c', 'd']), 'e', true);
    assert.sameMembers([...selected], ['c', 'd', 'e']);
    assert.sameMembers([...toggleRubricItem(items, selected, 'd', false)], ['c', 'e']);
  });
});

describe('describeSelectionProblem', () => {
  it.each([
    ['exactly_one', 0, 'Not enough items selected'],
    ['exactly_one', 1, null],
    ['exactly_one', 2, 'Too many items selected'],
    ['up_to_one', 0, null],
    ['up_to_one', 2, 'Too many items selected'],
    ['at_least_one', 0, 'Not enough items selected'],
    ['at_least_one', 3, null],
  ] as const)('%s with %s selected', (rule, selectedCount, expected) => {
    assert.equal(describeSelectionProblem(rule, selectedCount), expected);
  });
});

describe('hasOverLimitGroup', () => {
  it('finds a select-one group with more than one item selected', () => {
    assert.isFalse(hasOverLimitGroup(items, new Set(['correct', 'a', 'c', 'd', 'e'])));
    assert.isTrue(hasOverLimitGroup(items, new Set(['a', 'b'])));
  });
});
