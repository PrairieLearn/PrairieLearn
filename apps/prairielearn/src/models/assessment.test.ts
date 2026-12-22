import { afterAll, assert, beforeAll, describe, it } from 'vitest';

import { TEST_COURSE_PATH } from '../lib/paths.js';
import * as helperCourse from '../tests/helperCourse.js';
import * as helperDb from '../tests/helperDb.js';

import {
  selectAssessmentByShortName,
  selectAssessmentToolDefaults,
  selectOptionalAssessmentByShortName,
  selectZoneToolOverrides,
} from './assessment.js';

async function getAssessmentIdByShortName(shortName: string) {
  const assessment = await selectAssessmentByShortName({
    course_instance_id: '1',
    short_name: shortName,
  });
  return assessment.id;
}

describe('assessment model', () => {
  beforeAll(async () => {
    await helperDb.before();
    await helperCourse.syncCourse(TEST_COURSE_PATH);
  });
  afterAll(helperDb.after);

  it('only finds an assessment in the requested course instance', async () => {
    const assessment = await selectOptionalAssessmentByShortName({
      course_instance_id: '2',
      short_name: 'exam1-automaticTestSuite',
    });
    assert.isNull(assessment);
  });

  describe('selectAssessmentToolDefaults', () => {
    it('returns assessment-level tool defaults', async () => {
      const assessmentId = await getAssessmentIdByShortName('exam20-assessmentTools');
      const defaults = await selectAssessmentToolDefaults({ assessment_id: assessmentId });

      assert.isArray(defaults);
      assert.isAbove(defaults.length, 0);

      // oxlint-disable-next-line typescript/no-unnecessary-condition
      const calculator = defaults.find((t) => t.tool === 'calculator');
      assert.isNotNull(calculator);
      assert.equal(calculator?.enabled, true);
      assert.isNull(calculator?.zone_id);
    });

    it('returns empty array for assessment without tools', async () => {
      const assessmentId = await getAssessmentIdByShortName('exam1-automaticTestSuite');
      const defaults = await selectAssessmentToolDefaults({ assessment_id: assessmentId });

      assert.isArray(defaults);
      assert.equal(defaults.length, 0);
    });
  });

  describe('selectZoneToolOverrides', () => {
    it('returns zone-level tool overrides', async () => {
      const assessmentId = await getAssessmentIdByShortName('exam20-assessmentTools');
      const overrides = await selectZoneToolOverrides({ assessment_id: assessmentId });

      assert.isArray(overrides);
      assert.isAbove(overrides.length, 0);

      // oxlint-disable-next-line typescript/no-unnecessary-condition
      const calcOverride = overrides.find((o) => o.tool === 'calculator');
      assert.isNotNull(calcOverride);
      assert.equal(calcOverride?.enabled, false);
      assert.equal(calcOverride?.zone_number, 1);
    });

    it('returns empty array for assessment without zone tool overrides', async () => {
      const assessmentId = await getAssessmentIdByShortName('exam1-automaticTestSuite');
      const overrides = await selectZoneToolOverrides({ assessment_id: assessmentId });

      assert.isArray(overrides);
      assert.equal(overrides.length, 0);
    });
  });
});
