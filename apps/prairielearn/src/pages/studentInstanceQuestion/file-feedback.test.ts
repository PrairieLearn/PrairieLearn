import { expect, test } from 'vitest';

import { features } from '../../lib/features/index.js';

import { canViewFileFeedback } from './file-feedback.js';

test('withholds marked-up exam feedback until delayed grades can be shown', async () => {
  const exam = {
    assessment: { type: 'Exam' },
    assessment_question: { allow_real_time_grading: false },
    authz_result: { show_closed_assessment_score: true },
    assessment_instance: { open: true },
  } as const;
  await features.runWithOverrides({ 'submission-file-annotations': true }, async () => {
    expect(await canViewFileFeedback(exam)).toBe(false);
    const closed = { ...exam, assessment_instance: { open: false } };
    expect(await canViewFileFeedback(closed)).toBe(true);
    expect(
      await canViewFileFeedback({
        ...closed,
        authz_result: { show_closed_assessment_score: false },
      }),
    ).toBe(false);
  });
});
