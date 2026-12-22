import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { z } from 'zod';

import { loadSqlEquiv, queryRow, queryRows, queryScalar } from '@prairielearn/postgres';
import { generatePrefixCsrfToken } from '@prairielearn/signed-token';
import { IdSchema } from '@prairielearn/zod';

import { makeAssessmentInstance } from '../lib/assessment.js';
import { getAssessmentQuestionTrpcUrl } from '../lib/client/url.js';
import { config } from '../lib/config.js';
import type { Assessment } from '../lib/db-types.js';
import { features } from '../lib/features/index.js';
import type { DraftChange, GradingVersion, ManualGradeDraft } from '../lib/manual-grading-draft.js';
import {
  selectRubricData,
  updateAssessmentQuestionRubric,
  updateInstanceQuestionScore,
} from '../lib/manualGrading.js';
import { selectAssessmentQuestionById } from '../models/assessment-question.js';
import { selectAssessmentByTid } from '../models/assessment.js';
import {
  insertCourseInstancePermissions,
  insertCoursePermissionsByUserUid,
} from '../models/course-permissions.js';
import { ManualGradingConflict, selectManualGradingState } from '../models/manual-grading-draft.js';
import { listManualGradingHistory } from '../models/manual-grading-publication.js';
import { createAssessmentQuestionTrpcClient } from '../trpc/assessmentQuestion/client.js';

import * as helperServer from './helperServer.js';
import { withUser } from './utils/auth.js';

const sql = loadSqlEquiv(import.meta.url);
const fixtureSchema = z.object({
  variant_id: IdSchema,
  instance_question_id: IdSchema,
  assessment_question_id: IdSchema,
});

function getGradingState(submission_id: string) {
  return queryRow(sql.select_grading_state, { submission_id }, z.record(z.string(), z.unknown()));
}

const draftGrade: ManualGradeDraft = {
  manualPoints: '2',
  manualPercentage: '50',
  autoPoints: '0',
  autoPercentage: '0',
  autoEditing: false,
  adjustmentPoints: '',
  adjustmentPercentage: '',
  selectedRubricItemIds: [],
  feedback: 'Explain the first step.',
};

describe('manual grading', () => {
  let assessment: Assessment;
  let fixture: z.infer<typeof fixtureSchema>;
  let otherFixture: z.infer<typeof fixtureSchema>;

  beforeAll(helperServer.before());
  afterAll(helperServer.after);
  beforeAll(async () => {
    assessment = await selectAssessmentByTid({
      course_instance_id: '1',
      tid: 'hw21-annotatedAnswers',
    });
    const assessmentInstanceId = await makeAssessmentInstance({
      assessment,
      user_id: '1',
      authn_user_id: '1',
      mode: 'Public',
      time_limit_min: null,
      date: new Date(),
      client_fingerprint_id: null,
    });
    [fixture, otherFixture] = await queryRows(
      sql.insert_variants,
      { assessment_instance_id: assessmentInstanceId },
      fixtureSchema,
    );
  });

  async function submit(
    target: z.infer<typeof fixtureSchema> = fixture,
    submitted_answer: Record<string, unknown> = {},
    authnUserId = '1',
  ) {
    const {
      variant_id: variantId,
      assessment_question_id: assessmentQuestionId,
      instance_question_id: instanceQuestionId,
    } = target;
    const submissionId = await queryScalar(
      sql.insert_submission,
      { variant_id: variantId, submitted_answer: JSON.stringify(submitted_answer) },
      IdSchema,
    );
    const ids = { courseInstanceId: '1', assessmentId: assessment.id, assessmentQuestionId };
    const { manualGradingDrafts: drafts } = createAssessmentQuestionTrpcClient({
      ...ids,
      urlBase: `http://localhost:${config.serverPort}`,
      csrfToken: generatePrefixCsrfToken(
        { url: getAssessmentQuestionTrpcUrl(ids), authn_user_id: authnUserId },
        config.secretKey,
      ),
    });
    return {
      submissionId,
      state: () => selectManualGradingState({ submissionId, assessmentQuestionId }),
      saveGrade: (draft: DraftChange) => drafts.save.mutate({ submissionId, draft }),
      discard: (expected: GradingVersion) => drafts.discard.mutate({ submissionId, expected }),
      graded: () => getGradingState(submissionId),
      grade: ({
        expected,
        modifiedAt = null,
      }: {
        expected?: GradingVersion;
        modifiedAt?: Date | null;
      } = {}) =>
        updateInstanceQuestionScore({
          assessment,
          instance_question_id: instanceQuestionId,
          submission_id: submissionId,
          authn_user_id: '1',
          check_modified_at: modifiedAt,
          score: { manual_points: expected ? 0 : 1 },
          draft: expected && { assessmentQuestionId, expected, usePercentage: false },
        }),
    };
  }

  async function setRubric(
    target: z.infer<typeof fixtureSchema>,
    items: { description: string; id?: string }[],
  ) {
    await updateAssessmentQuestionRubric({
      assessment,
      assessment_question_id: target.assessment_question_id,
      use_rubric: true,
      replace_auto_points: false,
      starting_points: 4,
      min_points: 0,
      max_extra_points: 0,
      rubric_items: items.map((item, order) => ({
        ...item,
        order,
        points: -1,
        always_show_to_students: false,
      })),
      tag_for_manual_grading: false,
      grader_guidelines: null,
      authn_user_id: '1',
    });
    const rubric = await selectRubricData({
      assessment_question: await selectAssessmentQuestionById(target.assessment_question_id),
    });
    return rubric!.rubric_items.map(({ rubric_item }) => ({
      rubricItemId: rubric_item.id,
      description: rubric_item.description,
    }));
  }

  const conflict = { data: { code: 'CONFLICT' } };
  const forbidden = { data: { code: 'FORBIDDEN' } };
  describe('with manual grading drafts', () => {
    beforeAll(() => features.enable('manual-grading-drafts'));
    afterAll(() => features.disable('manual-grading-drafts'));

    test('requires review when a score update supersedes the draft’s original grade', async () => {
      const sub = await submit(otherFixture, {});
      await sub.saveGrade({ ...(await sub.state()), grade: draftGrade });
      await sub.grade();
      const stale = await sub.state();
      expect(stale).toMatchObject({ grade: draftGrade, stale: true });
      await expect(sub.grade({ expected: stale })).rejects.toThrow(ManualGradingConflict);
      expect((await sub.graded()).manual_points).toBe(1);
      const draft = { ...stale, grade: draftGrade };
      await expect(sub.saveGrade(draft)).rejects.toMatchObject(conflict);
      await sub.saveGrade({ ...draft, review: true });
      expect(await sub.state()).toMatchObject({ grade: draftGrade, stale: false });
    });

    test('accepts an initial zero without files and rejects grading after resubmission', async () => {
      const sub = await submit(otherFixture, {});
      await sub.grade({ expected: await sub.state() });
      const graded = await sub.graded();
      expect(graded.manual_points).toBe(0);
      const published = await sub.state();
      await expect(sub.grade({ expected: published })).rejects.toThrow(ManualGradingConflict);
      await sub.saveGrade({ ...published, grade: draftGrade });
      const expected = await sub.state();
      const replacement = await submit(otherFixture, {});
      await expect(sub.grade({ expected })).rejects.toThrow(ManualGradingConflict);
      expect(await sub.graded()).toEqual(graded);
      expect(await replacement.state()).toMatchObject({ grade: null, published: false });
    });

    test('keeps each grade and its rubric wording with the correct attempt', async () => {
      const instanceQuestionId = otherFixture.instance_question_id;
      const [{ rubricItemId }] = await setRubric(otherFixture, [
        { description: 'Justify step {{submitted_answers.step}}' },
      ]);
      const sub = await submit(otherFixture, { step: 'two' });
      const { submissionId } = sub;
      const saveAndGrade = async (grade: ManualGradeDraft) => {
        await sub.saveGrade({ ...(await sub.state()), grade });
        return sub.grade({ expected: await sub.state() });
      };
      const first = await saveAndGrade({ ...draftGrade, selectedRubricItemIds: [rubricItemId] });
      const second = await saveAndGrade({ ...draftGrade, feedback: 'Full credit.' });
      await setRubric(otherFixture, [{ description: 'New rubric wording', id: rubricItemId }]);

      const replacement = await submit(otherFixture);
      const [latest, previous] = await listManualGradingHistory({ instanceQuestionId });
      expect(latest).toMatchObject({
        submissionId: replacement.submissionId,
        publications: [],
      });
      expect(previous.submissionId).toBe(submissionId);
      expect(previous.publications).toMatchObject([
        {
          gradingJobId: second.grading_job_id,
          grade: { points: 4, feedback: 'Full credit.', rubric: { items: [{ applied: false }] } },
        },
        {
          gradingJobId: first.grading_job_id,
          grade: {
            points: 3,
            feedback: draftGrade.feedback,
            rubric: { items: [{ applied: true, description: 'Justify step two' }] },
          },
        },
      ]);
    });

    test('a student data viewer cannot save or discard grader drafts', async () => {
      const user = {
        uid: 'annotation-viewer@example.com',
        name: 'Viewer',
        uin: 'annotation-viewer',
      };
      const { id } = await insertCoursePermissionsByUserUid({
        course_id: '1',
        uid: user.uid,
        course_role: 'None',
        authn_user_id: '1',
      });
      await insertCourseInstancePermissions({
        course_id: '1',
        course_instance_id: '1',
        user_id: id,
        course_instance_role: 'Student Data Viewer',
        authn_user_id: '1',
      });
      const sub = await submit(fixture, {}, id);
      const expected = await sub.state();
      await withUser(user, async () => {
        const draft = { ...expected, grade: draftGrade };
        await expect(sub.saveGrade(draft)).rejects.toMatchObject(forbidden);
        await expect(sub.discard(expected)).rejects.toMatchObject(forbidden);
      });
    });
  });

  test('disallows drafts when disabled', async () => {
    const sub = await submit();
    await expect(
      sub.saveGrade({ ...(await sub.state()), grade: draftGrade }),
    ).rejects.toMatchObject(forbidden);
  });
});
