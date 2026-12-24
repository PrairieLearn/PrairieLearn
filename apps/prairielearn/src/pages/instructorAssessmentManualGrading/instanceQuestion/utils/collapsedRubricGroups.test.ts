import { assert, describe, it } from 'vitest';

import { parseCollapsedGroupIds, toggleCollapsedGroupId } from './collapsedRubricGroups.js';

describe('parseCollapsedGroupIds', () => {
  it('reads a stored list and ignores values that are not IDs', () => {
    assert.deepEqual(parseCollapsedGroupIds('["1","2",3,null]'), ['1', '2']);
  });

  it('treats a missing or corrupted value as nothing collapsed', () => {
    assert.deepEqual(parseCollapsedGroupIds(null), []);
    assert.deepEqual(parseCollapsedGroupIds('not json'), []);
    assert.deepEqual(parseCollapsedGroupIds('{"1":true}'), []);
  });
});

describe('toggleCollapsedGroupId', () => {
  it('adds a group that was expanded and removes one that was collapsed', () => {
    assert.deepEqual(toggleCollapsedGroupId(['1'], '2'), ['1', '2']);
    assert.deepEqual(toggleCollapsedGroupId(['1', '2'], '1'), ['2']);
  });

  it('drops the oldest groups once the list is full', () => {
    const full = Array.from({ length: 500 }, (_, i) => String(i));
    const next = toggleCollapsedGroupId(full, 'new');
    assert.lengthOf(next, 500);
    assert.equal(next[0], '1');
    assert.equal(next.at(-1), 'new');
  });
});
