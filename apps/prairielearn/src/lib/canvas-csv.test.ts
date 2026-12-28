import { expect, test } from 'vitest';

import { canvasAssignmentName } from './canvas-csv.js';

test('Canvas assignment names match the linked title without escaping CSV twice', () => {
  expect(canvasAssignmentName('HW1', 'Sets, "maps" and functions', 'Homework 1')).toBe(
    'HW1: Sets, "maps" and functions',
  );
});

test('Canvas keeps the previous heading when the assessment has no title', () => {
  expect(canvasAssignmentName('HW1', '', 'Homework 1')).toBe('Homework 1');
  expect(canvasAssignmentName('HW1', null, 'Homework 1')).toBe('Homework 1');
});
