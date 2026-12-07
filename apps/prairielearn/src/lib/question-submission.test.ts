import { expect, test } from 'vitest';

import { parseSubmissionBody } from './question-submission.js';

test('rejects a null legacy submission as a bad request', () => {
  expect(() => parseSubmissionBody({ postData: 'null' }, 'Calculation')).toThrow(
    expect.objectContaining({ status: 400 }),
  );
});
