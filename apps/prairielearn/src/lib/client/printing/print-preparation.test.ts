import { expect, it } from 'vitest';

import { DEFAULT_PRINT_SETTINGS } from '../../printing/print-settings.js';

import { printLayoutSearch } from './print-preparation.js';

it('keeps long custom instructions out of preview URLs and invalidates them after edits', () => {
  const settings = {
    ...DEFAULT_PRINT_SETTINGS,
    useCustomInstructions: true,
    customInstructions: '答题说明'.repeat(5_000),
  };
  const search = printLayoutSearch(settings);
  expect(search.length).toBe(
    printLayoutSearch({ ...settings, customInstructions: 'Short instructions.' }).length,
  );
  expect(
    printLayoutSearch({ ...settings, customInstructions: `${settings.customInstructions}!` }),
  ).not.toBe(search);
  expect(printLayoutSearch({ ...settings, customInstructions: '' })).not.toBe(
    printLayoutSearch({ ...settings, useCustomInstructions: false }),
  );
});
