import { assert, describe, it } from 'vitest';

import {
  type EditorTreeRow,
  depthsFromParents,
  groupWarning,
  isSortedByPoints,
  projectDrop,
  removeSubtree,
  rubricPointRange,
  sortItemsByPoints,
  subgroupBlocker,
  treeGuides,
} from './RubricSettings.tree.js';

type Row = EditorTreeRow & { name: string };

/**
 * Builds rows from strings like "  G name", "  G name exactly_one" (group with
 * a selection rule) or "  name:3" (item with points).
 */
function rows(...specs: string[]): Row[] {
  return specs.map((spec) => {
    const depth = (spec.length - spec.trimStart().length) / 2;
    const text = spec.trim();
    const isGroup = text.startsWith('G ');
    const [name, rule = ''] = (isGroup ? text.slice(2) : text).split(' ');
    const [label, points = '1'] = name.split(':');
    return {
      name: label,
      depth,
      rubric_item: {
        is_group: isGroup,
        points: isGroup ? 0 : Number(points),
        selection_rule: (rule || null) as EditorTreeRow['rubric_item']['selection_rule'],
      },
    };
  });
}

const shape = (list: Row[]) => list.map((row) => `${'  '.repeat(row.depth)}${row.name}`);

describe('depthsFromParents', () => {
  it('derives depths from parent ids', () => {
    assert.deepEqual(
      depthsFromParents([
        { id: '1', parent_id: null },
        { id: '2', parent_id: '1' },
        { id: '3', parent_id: '2' },
        { id: '4', parent_id: null },
      ]),
      [0, 1, 2, 0],
    );
  });
});

describe('sorting and removing rows', () => {
  const list = rows('a', 'G g', '  b', '  c', 'd');

  it('sorts items by points within each group, leaving groups in place', () => {
    const rubric = rows('a:5', 'G g', '  b:1', '  c:3', '  d:-2', '  e:3', 'f:4', 'h:9');
    const highest = sortItemsByPoints(rubric, 'highest-first');
    assert.deepEqual(shape(highest), ['h', 'g', '  c', '  e', '  b', '  d', 'a', 'f']);
    assert.isFalse(isSortedByPoints(rubric, 'highest-first'));
    assert.isTrue(isSortedByPoints(highest, 'highest-first'));
    assert.isFalse(isSortedByPoints(highest, 'lowest-first'));
    assert.deepEqual(shape(sortItemsByPoints(rubric, 'lowest-first')), [
      'f',
      'g',
      '  d',
      '  b',
      '  c',
      '  e',
      'a',
      'h',
    ]);
  });

  it('removes a group with its children', () => {
    assert.deepEqual(shape(removeSubtree(list, 1)), ['a', 'd']);
  });
});

describe('rubricPointRange', () => {
  it('sums items without rules', () => {
    assert.deepEqual(rubricPointRange(rows('a:2', 'G g', '  b:3', '  c:-1')), { max: 5, min: -1 });
  });

  it('counts only the allowed number of items in a group with a rule', () => {
    assert.deepEqual(rubricPointRange(rows('G g exactly_one', '  a:3', '  b:2', '  c:0')), {
      max: 3,
      min: 0,
    });
    assert.deepEqual(rubricPointRange(rows('G g up_to_one', '  a:-1', '  b:-0.5', '  c:-2')), {
      max: 0,
      min: -2,
    });
    assert.deepEqual(rubricPointRange(rows('G g at_least_one', '  a:1', '  b:-0.5', '  c:-2')), {
      max: 1,
      min: -2.5,
    });
  });
});

describe('treeGuides', () => {
  it('continues a group line past rows until its last child', () => {
    assert.deepEqual(treeGuides(rows('G g', '  G h', '    a', '    b', '  c', 'd')), [
      [],
      ['branch'],
      ['pass', 'branch'],
      ['pass', 'end'],
      ['end'],
      [],
    ]);
    assert.deepEqual(treeGuides(rows('G g', '  G h', '    a')), [[], ['end'], ['none', 'end']]);
  });
});

describe('subgroupBlocker', () => {
  it('allows a subgroup only in top-level groups without a selection rule', () => {
    const list = rows('G g', '  a', 'G r exactly_one', '  b', 'G h', '  G i', '    c');
    assert.isNull(subgroupBlocker(list, 0));
    assert.match(subgroupBlocker(list, 2) ?? '', /Any number/);
    assert.match(subgroupBlocker(list, 5) ?? '', /at most 3 levels/);
  });
});

describe('groupWarning', () => {
  it('flags empty groups, blocking saves when they require a selection', () => {
    const list = rows('G empty', 'G required exactly_one', 'G ok exactly_one', '  a');
    assert.deepEqual(groupWarning(list, 0), {
      label: 'Empty group',
      body: 'Add items to this group, or delete it.',
      blocksSave: false,
    });
    assert.isTrue(groupWarning(list, 1)?.blocksSave);
    assert.isNull(groupWarning(list, 2));
    assert.isNull(groupWarning(list, 3));
  });
});

describe('projectDrop', () => {
  const none = () => false;
  const drop = (
    list: Row[],
    activeIdx: number,
    overIdx: number,
    depthOffset = 0,
    isCollapsed: (i: number) => boolean = none,
  ) => {
    const result = projectDrop(list, { activeIdx, overIdx, depthOffset, isCollapsed });
    return 'blocked' in result ? result.blocked : shape(result.rows);
  };

  it('reorders rows at their own depth', () => {
    const list = rows('a', 'b', 'c');
    assert.deepEqual(drop(list, 0, 2), ['b', 'c', 'a']);
    assert.deepEqual(drop(list, 2, 0), ['c', 'a', 'b']);
  });

  it('moves a row into the group above when dragged right, and out when dragged left', () => {
    const list = rows('G g', '  a', 'b');
    assert.deepEqual(drop(list, 2, 2, 1), ['g', '  a', '  b']);
    assert.deepEqual(drop(list, 1, 1, -1), ['g', 'a', 'b']);
  });

  it('keeps a row inside a group when dropped between two of its items', () => {
    const list = rows('G g', '  a', '  b', 'c');
    assert.deepEqual(drop(list, 3, 2, -5), ['g', '  a', '  c', '  b']);
  });

  it('moves a group with its contents', () => {
    const list = rows('a', 'G g', '  b', 'c');
    assert.deepEqual(drop(list, 1, 3), ['a', 'c', 'g', '  b']);
  });

  it('respects the depth limit and selection rules', () => {
    const deep = rows('G g', '  G h', '    a', 'G i', '  b');
    // Inside `h`, the item in `i` would be 4 levels deep, so `i` stops in `g`.
    assert.deepEqual(drop(deep, 3, 3, 2), ['g', '  h', '    a', '  i', '    b']);
    assert.equal(drop(deep, 3, 2), 'Rubrics can have at most 3 levels.');
    // An empty group still needs a level for its first item.
    const empty = rows('G g', '  G h', '    a', 'G e');
    assert.deepEqual(drop(empty, 3, 3, 2), ['g', '  h', '    a', '  e']);
    // So does an empty group inside the dragged one.
    const emptyInside = rows('G g', '  a', 'G p', '  G e');
    assert.deepEqual(drop(emptyInside, 2, 2, 1), ['g', '  a', 'p', '  e']);
    const ruled = rows('G r exactly_one', '  a', 'G g', '  b');
    assert.deepEqual(drop(ruled, 2, 2, 1), ['r', '  a', 'g', '  b']);
    assert.deepEqual(drop(rows('G r exactly_one', '  a', 'b'), 2, 2, 1), ['r', '  a', '  b']);
    assert.equal(
      drop(rows('G r exactly_one', '  a', '  b', 'G g', '  c'), 3, 1),
      'Groups can only go inside a group set to "Any number".',
    );
  });

  it("doesn't drop into a collapsed group", () => {
    const list = rows('a', 'G g', '  b', 'c');
    assert.deepEqual(
      drop(list, 0, 1, 1, (i) => i === 1),
      ['g', '  b', 'a', 'c'],
    );
  });

  it('rejects dropping a row inside itself', () => {
    assert.equal(drop(rows('G g', '  a'), 0, 1), "A group can't go inside itself.");
  });
});
