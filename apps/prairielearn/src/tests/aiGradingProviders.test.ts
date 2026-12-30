import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { loadSqlEquiv, queryRow, queryScalar } from '@prairielearn/postgres';
import * as publicFetch from '@prairielearn/public-fetch';
import { generatePrefixCsrfToken } from '@prairielearn/signed-token';
import { getAppError } from '@prairielearn/trpc/client';
import { IdSchema } from '@prairielearn/zod';

import * as canvasRendering from '../ee/lib/ai-grading/ai-grading-canvases.js';
import * as discovery from '../ee/lib/ai-grading/ai-grading-model-discovery.js';
import { stripHtmlForAiGrading } from '../ee/lib/ai-grading/ai-grading-render.js';
import { aiGrade } from '../ee/lib/ai-grading/ai-grading.js';
import { makeAssessmentInstance } from '../lib/assessment.js';
import { config } from '../lib/config.js';
import { AiGradingJobSchema, GradingJobSchema, InstanceQuestionSchema } from '../lib/db-types.js';
import { decryptFromStorage } from '../lib/encrypted-storage.js';
import { features } from '../lib/features/index.js';
import { saveSubmission } from '../lib/grading.js';
import { updateAssessmentQuestionRubric } from '../lib/manualGrading.js';
import { ensureVariant } from '../lib/question-variant.js';
import * as progress from '../lib/serverJobProgressSocket.js';
import { selectCredentials, updateUseCustomApiKeys } from '../models/ai-grading-credentials.js';
import { selectCreditPool } from '../models/ai-grading-credit-pool.js';
import { selectAssessmentQuestionByQuestionId } from '../models/assessment-question.js';
import { selectAssessmentByTid } from '../models/assessment.js';
import { selectAuditEvents } from '../models/audit-event.js';
import {
  insertCourseInstancePermissions,
  insertCoursePermissionsByUserUid,
} from '../models/course-permissions.js';
import { selectCourseByShortName } from '../models/course.js';
import { generateAndEnrollUsers } from '../models/enrollment.js';
import { selectQuestionByQid } from '../models/question.js';
import type { AiGradingProvidersError } from '../trpc/courseInstance/ai-grading-providers.js';
import { createCourseInstanceTrpcClient } from '../trpc/courseInstance/client.js';

import * as helperServer from './helperServer.js';
import { type AuthUser, getConfiguredUser, getOrCreateUser, withUser } from './utils/auth.js';

const sql = loadSqlEquiv(import.meta.url);
const editor: AuthUser = { uid: 'custom-provider-editor', name: 'Editor', uin: '00000123' };
const base_url = 'https://provider.example/v1/';
const secret_key = 'test-provider-secret-key';
const model_id = 'gpt-6-sol';
const discover = vi.spyOn(discovery, 'discoverAiGradingModels');

async function client(courseInstanceId = '1', user?: AuthUser) {
  const dbUser = user ? await getOrCreateUser(user) : await getConfiguredUser();
  return createCourseInstanceTrpcClient({
    courseInstanceId,
    urlBase: `http://localhost:${config.serverPort}`,
    csrfToken: generatePrefixCsrfToken(
      {
        url: `/pl/course_instance/${courseInstanceId}/instructor/trpc`,
        authn_user_id: dbUser.id,
      },
      config.secretKey,
    ),
  });
}

describe('custom AI grading provider API', { concurrent: false }, () => {
  let credentialId: string;
  let authnUserId: string;
  const enterpriseBefore = config.isEnterprise;
  beforeAll(async () => {
    config.isEnterprise = true;
    await helperServer.before()();
    await features.enable('ai-grading');
    authnUserId = (await getConfiguredUser()).id;
    const user = await getOrCreateUser(editor);
    await insertCoursePermissionsByUserUid({
      course_id: '1',
      uid: user.uid,
      course_role: 'Previewer',
      authn_user_id: authnUserId,
    });
    await insertCourseInstancePermissions({
      course_id: '1',
      user_id: user.id,
      course_instance_id: '1',
      course_instance_role: 'Student Data Editor',
      authn_user_id: authnUserId,
    });
  });
  beforeEach(() => {
    discover.mockReset();
    discover.mockResolvedValue(['model-a', 'model-b']);
  });
  afterAll(async () => {
    discover.mockRestore();
    await helperServer.after();
    config.isEnterprise = enterpriseBefore;
  });

  async function createSubmission() {
    const courseInstance = await updateUseCustomApiKeys({
      course_instance_id: '1',
      ai_grading_use_custom_api_keys: true,
    });
    const course = await selectCourseByShortName('QA 101');
    const assessment = await selectAssessmentByTid({
      course_instance_id: courseInstance.id,
      tid: 'hw10-aiGrading',
    });
    const question = await selectQuestionByQid({ course_id: course.id, qid: 'aiGradingRubrics' });
    const assessment_question = await selectAssessmentQuestionByQuestionId({
      assessment_id: assessment.id,
      question_id: question.id,
    });
    const [student] = await generateAndEnrollUsers({
      count: 1,
      course_instance_id: courseInstance.id,
    });
    const assessmentInstanceId = await makeAssessmentInstance({
      assessment,
      user_id: student.id,
      authn_user_id: student.id,
      mode: 'Public',
      time_limit_min: null,
      date: new Date(),
      client_fingerprint_id: null,
    });
    const instanceQuestionId = await queryScalar(
      sql.select_test_instance_question_id,
      { assessment_instance_id: assessmentInstanceId },
      IdSchema,
    );
    const variant = await ensureVariant({
      question_id: question.id,
      instance_question_id: instanceQuestionId,
      user_id: student.id,
      authn_user_id: student.id,
      course_instance: courseInstance,
      variant_course: course,
      question_course: course,
      options: {},
      require_open: false,
      client_fingerprint_id: null,
    });
    const { submission_id: submissionId } = await saveSubmission(
      {
        variant_id: variant.id,
        user_id: student.id,
        auth_user_id: student.id,
        submitted_answer: { explanation: 'The range and the coefficient are incorrect.' },
      },
      variant,
      question,
      course,
    );
    return {
      course,
      courseInstance,
      assessment,
      question,
      assessment_question,
      instanceQuestionId,
      submissionId,
    };
  }

  /** Runs an AI grading job in which the model returns the given output. */
  async function gradeWithModelOutput(
    {
      course,
      courseInstance,
      assessment,
      question,
      assessment_question,
      instanceQuestionId,
    }: Awaited<ReturnType<typeof createSubmission>>,
    output: Record<string, unknown>,
  ) {
    discover.mockResolvedValue([model_id]);
    const progressUpdate = vi.spyOn(progress, 'emitServerJobProgressUpdate').mockResolvedValue();
    // Browser capture is covered by Playwright; these tests exercise the job itself.
    const prepareCanvasHtml = vi
      .spyOn(canvasRendering, 'prepareCanvasHtmlForAiGrading')
      .mockImplementation(({ panelHtml }) => stripHtmlForAiGrading(panelHtml));
    const fetch = vi.spyOn(publicFetch, 'publicFetch').mockResolvedValue(
      Response.json({
        id: 'test-completion',
        object: 'chat.completion',
        created: 0,
        model: model_id,
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: JSON.stringify(output) },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      }) as unknown as Awaited<ReturnType<typeof publicFetch.publicFetch>>,
    );
    try {
      const jobId = await aiGrade({
        course,
        course_instance: courseInstance,
        assessment,
        question,
        assessment_question,
        urlPrefix: '/pl',
        authn_user_id: authnUserId,
        user_id: authnUserId,
        mode: 'selected',
        instance_question_ids: [instanceQuestionId],
        model_id,
        provider: 'openai-compatible',
        credential_id: credentialId,
      });
      await helperServer.waitForJobSequence(jobId);
      return { jobId, failureDetail: progressUpdate.mock.lastCall?.[0].job_failure_detail };
    } finally {
      fetch.mockRestore();
      progressUpdate.mockRestore();
      prepareCanvasHtml.mockRestore();
    }
  }

  it('discovers before saving without persisting a credential', async () => {
    const api = await client();
    await expect(api.aiGradingProviders.discover.mutate({ base_url, secret_key })).resolves.toEqual(
      { models: ['model-a', 'model-b'] },
    );
    expect(await selectCredentials('1')).toEqual([]);
    expect(discover).toHaveBeenCalledWith({
      baseUrl: base_url,
      apiKey: secret_key,
      courseInstanceId: '1',
    });
  });

  it('saves encrypted configuration with safe metadata and redacted audit', async () => {
    const api = await client();
    const result = await api.aiGradingProviders.save.mutate({
      base_url,
      secret_key,
      expected_credential_id: null,
    });
    credentialId = result.credential.id;
    expect(result.credential.base_url).toBe('https://provider.example/v1');
    expect(result.credential.apiKeyMasked).not.toContain(secret_key);
    expect(result.credential).not.toHaveProperty('encrypted_secret_key');
    const [stored] = await selectCredentials('1');
    expect(stored.encrypted_secret_key).not.toBe(secret_key);
    expect(decryptFromStorage(stored.encrypted_secret_key)).toBe(secret_key);
    const events = await selectAuditEvents({
      course_instance_id: '1',
      agent_authn_user_id: authnUserId,
      table_names: ['course_instance_ai_grading_credentials'],
    });
    expect(events).toHaveLength(1);
    expect(events[0].new_row).toMatchObject({
      encrypted_secret_key: '[REDACTED]',
      id: credentialId,
    });
  });

  it('lists only safe custom provider metadata for model selection', async () => {
    const api = await client();
    await expect(api.aiGradingProviders.list.query()).resolves.toEqual({
      credential: {
        id: credentialId,
        provider: 'openai-compatible',
        base_url: 'https://provider.example/v1',
      },
    });
    await withUser(editor, async () => {
      const editorApi = await client('1', editor);
      expect((await editorApi.aiGradingProviders.list.query()).credential?.id).toBe(credentialId);
    });
    const other = await client('2');
    await expect(other.aiGradingProviders.list.query()).resolves.toEqual({ credential: null });
  });

  it('loads models using only the saved server-side configuration', async () => {
    const api = await client();
    await expect(
      api.aiGradingProviders.models.query({ credential_id: credentialId }),
    ).resolves.toEqual({ models: ['model-a', 'model-b'] });
    expect(discover).toHaveBeenCalledWith({
      baseUrl: 'https://provider.example/v1',
      apiKey: secret_key,
      courseInstanceId: '1',
    });
  });

  it(
    'grades a submission and remembers custom identity without using platform credits',
    { timeout: 30_000 },
    async () => {
      const context = await createSubmission();
      const { courseInstance, assessment, question, submissionId } = context;
      const credits = await selectCreditPool(courseInstance.id);
      const { jobId } = await gradeWithModelOutput(context, {
        explanation: 'Mostly correct',
        feedback: 'Explain the loop bounds.',
        score: 75,
      });
      await helperServer.waitForJobSequenceSuccess(jobId);
      const result = await queryRow(
        sql.select_test_grading_result,
        { job_sequence_id: jobId },
        z.object({
          ai_grading_job: AiGradingJobSchema,
          grading_job: GradingJobSchema,
          instance_question: InstanceQuestionSchema,
        }),
      );
      expect(result.ai_grading_job).toMatchObject({
        provider: 'openai-compatible',
        base_url: 'https://provider.example/v1',
        model: model_id,
        cost: null,
      });
      expect(result.grading_job).toMatchObject({
        grading_method: 'AI',
        submission_id: submissionId,
        manual_points: 3,
      });
      expect(result.instance_question).toMatchObject({
        manual_points: 3,
        is_ai_graded: true,
      });
      expect(
        await selectAssessmentQuestionByQuestionId({
          assessment_id: assessment.id,
          question_id: question.id,
        }),
      ).toMatchObject({
        ai_grading_last_selected_model: model_id,
        ai_grading_last_selected_credential_id: credentialId,
      });
      expect(await selectCreditPool(courseInstance.id)).toEqual(credits);
    },
  );

  it(
    'rejects a grade with too many items selected in a rubric group',
    { timeout: 30_000 },
    async () => {
      const context = await createSubmission();
      const { assessment, assessment_question, instanceQuestionId } = context;
      await updateAssessmentQuestionRubric({
        assessment,
        assessment_question_id: assessment_question.id,
        use_rubric: true,
        replace_auto_points: false,
        starting_points: 0,
        min_points: 0,
        max_extra_points: 0,
        rubric_items: [
          {
            order: 0,
            depth: 0,
            is_group: true,
            description: 'Proof',
            points: 0,
            selection_rule: 'exactly_one' as const,
          },
          { order: 1, depth: 1, description: 'Complete proof', points: 2 },
          { order: 2, depth: 1, description: 'Proof with a gap', points: 1 },
        ].map((item) => ({
          ...item,
          explanation: null,
          grader_note: null,
          always_show_to_students: true,
        })),
        tag_for_manual_grading: false,
        grader_guidelines: null,
        authn_user_id: authnUserId,
      });
      const selectInstanceQuestion = async () =>
        await queryRow(
          sql.select_test_instance_question,
          { instance_question_id: instanceQuestionId },
          InstanceQuestionSchema,
        );
      const before = await selectInstanceQuestion();

      const rejected = await gradeWithModelOutput(context, {
        explanation: 'Both apply',
        rubric_items: { '1': true, '2': true },
      });
      await helperServer.waitForJobSequenceStatus(rejected.jobId, 'Error');
      expect(rejected.failureDetail).toBe(
        'Only one item can be selected in the rubric group "Proof".',
      );
      expect(await selectInstanceQuestion()).toEqual(before);

      const accepted = await gradeWithModelOutput(context, {
        explanation: 'Complete',
        rubric_items: { '1': true, '2': false },
      });
      await helperServer.waitForJobSequenceSuccess(accepted.jobId);
      expect(await selectInstanceQuestion()).toMatchObject({
        manual_points: 2,
        is_ai_graded: true,
      });
    },
  );

  it('keeps the old configuration when provider validation fails', async () => {
    discover.mockRejectedValue(
      new discovery.AiGradingModelDiscoveryError(
        'authentication',
        'The provider rejected the API key.',
      ),
    );
    const api = await client();
    await expect(
      api.aiGradingProviders.save.mutate({
        base_url,
        secret_key: 'bad-key',
        expected_credential_id: credentialId,
      }),
    ).rejects.toMatchObject({ data: { code: 'BAD_REQUEST' } });
    const [stored] = await selectCredentials('1');
    expect(stored.id).toBe(credentialId);
    expect(decryptFromStorage(stored.encrypted_secret_key)).toBe(secret_key);
  });

  it('rejects stale selections and creates a new identity on replacement', async () => {
    const api = await client();
    await expect(
      api.aiGradingProviders.save.mutate({ base_url, secret_key, expected_credential_id: null }),
    ).rejects.toMatchObject({ data: { code: 'CONFLICT' } });
    const previousId = credentialId;
    const result = await api.aiGradingProviders.save.mutate({
      base_url,
      secret_key: 'replacement-secret',
      expected_credential_id: previousId,
    });
    credentialId = result.credential.id;
    expect(credentialId).not.toBe(previousId);
    expect(await selectCredentials('1')).toHaveLength(1);
    await expect(
      api.aiGradingProviders.save.mutate({
        base_url,
        secret_key,
        expected_credential_id: previousId,
      }),
    ).rejects.toMatchObject({ data: { code: 'CONFLICT' } });
  });

  it('does not load or delete another instance configuration', async () => {
    const api = await client('2');
    await expect(
      api.aiGradingProviders.models.query({ credential_id: credentialId }),
    ).rejects.toMatchObject({ data: { code: 'NOT_FOUND' } });
    await expect(
      api.aiGradingProviders.destroy.mutate({ credential_id: credentialId }),
    ).rejects.toMatchObject({ data: { code: 'NOT_FOUND' } });
    expect(discover).not.toHaveBeenCalled();
    expect(await selectCredentials('1')).toHaveLength(1);
  });

  it('allows grading editors to list models but reserves configuration changes for owners', async () => {
    await withUser(editor, async () => {
      const api = await client('1', editor);
      await expect(
        api.aiGradingProviders.models.query({ credential_id: credentialId }),
      ).resolves.toEqual({ models: ['model-a', 'model-b'] });
      await expect(
        api.aiGradingProviders.discover.mutate({ base_url, secret_key }),
      ).rejects.toMatchObject({ data: { code: 'FORBIDDEN' } });
      await expect(
        api.aiGradingProviders.save.mutate({
          base_url,
          secret_key,
          expected_credential_id: credentialId,
        }),
      ).rejects.toMatchObject({ data: { code: 'FORBIDDEN' } });
      await expect(
        api.aiGradingProviders.destroy.mutate({ credential_id: credentialId }),
      ).rejects.toMatchObject({ data: { code: 'FORBIDDEN' } });
    });
  });

  it('deletes the saved configuration', async () => {
    const api = await client();
    await api.aiGradingProviders.destroy.mutate({ credential_id: credentialId });
    expect(await selectCredentials('1')).toEqual([]);
    await expect(
      api.aiGradingProviders.models.query({ credential_id: credentialId }),
    ).rejects.toMatchObject({ data: { code: 'NOT_FOUND' } });
  });

  it('rejects requests when the feature is unavailable', async () => {
    await features.disable('ai-grading');
    try {
      const api = await client();
      const error = await api.aiGradingProviders.discover
        .mutate({ base_url, secret_key })
        .catch((error) => getAppError<AiGradingProvidersError['Discover']>(error));
      expect(error).toMatchObject({
        code: 'UNKNOWN',
        message: 'Access denied (feature not available)',
      });
      expect(discover).not.toHaveBeenCalled();
    } finally {
      await features.enable('ai-grading');
    }
  });
});
