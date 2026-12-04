import { assert, describe, it } from 'vitest';

import { migrateAssessmentAllowAccess } from './assessment-allow-access-migration.js';

describe('migrateAssessmentAllowAccess', () => {
  it('returns the accessControl array that replaces the rules, with the notes', () => {
    const result = migrateAssessmentAllowAccess({
      allowAccess: [
        { uids: ['student@example.com'], credit: 100 },
        { credit: 100, endDate: '2027-02-01T23:59:59' },
      ],
      fallbackReleaseDate: '2027-01-11T00:00:00',
    });

    assert.deepEqual(result.accessControl, [
      {
        dateControl: {
          release: { date: '2027-01-11T00:00:00' },
          due: { date: '2027-02-01T23:59:59' },
        },
      },
    ]);
    assert.deepEqual(result.errors, []);
    assert.include(result.notes.join('\n'), 'UID-based rules');
  });

  it('returns the errors and no accessControl when the rules cannot be converted', () => {
    const result = migrateAssessmentAllowAccess({
      allowAccess: [
        { credit: 50, endDate: '2027-02-01T23:59:59' },
        { credit: 100, startDate: '2027-02-02T00:00:01', endDate: '2027-02-08T23:59:59' },
      ],
      fallbackReleaseDate: '2027-01-11T00:00:00',
    });

    assert.isNull(result.accessControl);
    assert.isNotEmpty(result.errors);
  });
});
