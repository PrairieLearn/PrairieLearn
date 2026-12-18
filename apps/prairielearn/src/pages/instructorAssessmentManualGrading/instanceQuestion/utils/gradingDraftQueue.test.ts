import { expect, test, vi } from 'vitest';

import { withResolvers } from '@prairielearn/utils';

import type { DraftChange, ManualGradeDraft } from '../../../../lib/manual-grading-draft.js';

import { GradingDraftQueue } from './gradingDraftQueue.js';

const initial = {
  grade: null,
  revision: 0,
  baseVersion: 'initial',
  stale: false,
  published: false,
};
const grade: ManualGradeDraft = {
  feedback: 'First note',
  manualPoints: '3',
  manualPercentage: '75',
  autoPoints: '0',
  autoPercentage: '0',
  autoEditing: false,
  adjustmentPercentage: '',
  adjustmentPoints: '',
  selectedRubricItemIds: [],
};

test('editing feedback during a file save uses the acknowledged revision and latest inputs', async () => {
  const save = vi.fn(async (draft: DraftChange) => ({ draftRevision: draft.revision + 1 }));
  const queue = new GradingDraftQueue(initial, grade, save, () => {});
  const pending = withResolvers<{ draftRevision: number }>();
  const started = withResolvers<boolean>();
  const first = queue.annotate(
    (draft) => {
      expect(draft?.grade.selectedRubricItemIds).toEqual(['3']);
      started.resolve(true);
      return pending.promise;
    },
    { add: ['3'] },
  );
  await started.promise;
  const edited = { ...grade, feedback: 'Revised', selectedRubricItemIds: ['3'] };
  queue.edit(edited, false);
  const flush = queue.flush();
  expect(save).not.toHaveBeenCalled();
  pending.resolve({ draftRevision: 1 });
  await Promise.all([first, flush]);
  expect(save).toHaveBeenCalledWith(expect.objectContaining({ revision: 1, grade: edited }));
  expect(queue.currentVersion.revision).toBe(2);
  expect(queue.unsaved).toBe(false);
});

test('a failed save keeps the revision and local changes available for retry', async () => {
  const save = vi.fn(async (draft: DraftChange) => ({ draftRevision: draft.revision + 1 }));
  save.mockRejectedValueOnce(new Error('offline'));
  const queue = new GradingDraftQueue(initial, grade, save, () => {});
  queue.edit(grade, false);
  await expect(queue.flush()).rejects.toThrow('offline');
  expect(queue.unsaved).toBe(true);
  await queue.flush();
  expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ revision: 0, grade }));
  expect(queue.unsaved).toBe(false);
});
