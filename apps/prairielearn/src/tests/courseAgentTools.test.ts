import { afterAll, assert, beforeAll, describe, it, test, vi } from 'vitest';
import { z } from 'zod';

import { QuestionPreviewResponseSchema } from '@prairielearn/course-agent-types';
import { execute, loadSqlEquiv } from '@prairielearn/postgres';

import {
  COURSE_DATA_DATASETS,
  courseDataSchema,
  isStudentData,
} from '../ee/lib/course-agent/course-data/datasets.js';
import { insertCourseAgentConversation } from '../ee/models/course-agent-conversation.js';
import { ensureInstitutionAdministrator } from '../ee/models/institution-administrator.js';
import { makeAssessmentInstance } from '../lib/assessment.js';
import { dangerousFullSystemAuthz } from '../lib/authz-data-lib.js';
import { config } from '../lib/config.js';
import { createGroup, deleteGroup, removeUserFromGroup } from '../lib/groups.js';
import { insertIssue } from '../lib/issues.js';
import { selectAssessmentByShortName } from '../models/assessment.js';
import { createPublishingExtensionWithEnrollments } from '../models/course-instance-publishing-extensions.js';
import {
  selectCourseInstanceById,
  selectOptionalCourseInstanceByShortName,
} from '../models/course-instances.js';
import {
  deleteCourseInstancePermissions,
  deleteCoursePermissions,
  insertCourseInstancePermissions,
  insertCoursePermissionsByUserUid,
} from '../models/course-permissions.js';
import {
  generateAndEnrollUsers,
  inviteStudentByUid,
  selectUsersAndEnrollmentsByUidsInCourseInstance,
} from '../models/enrollment.js';
import {
  addLabelToEnrollments,
  selectStudentLabelsInCourseInstance,
} from '../models/student-label.js';

import { fetchCheerio } from './helperClient.js';
import * as helperExam from './helperExam.js';
import type { TestExamQuestion } from './helperExam.js';
import * as helperQuestion from './helperQuestion.js';
import * as helperServer from './helperServer.js';
import { getOrCreateUser, withUser } from './utils/auth.js';
import { withConfig } from './utils/config.js';

const sql = loadSqlEquiv(import.meta.url);

const locals = {} as {
  shouldHaveButtons: string[];
  postAction: string;
  question: TestExamQuestion;
  expectedResult: {
    submission_score: number;
    submission_correct: boolean;
    instance_question_points: number;
    instance_question_score_perc: number;
    assessment_instance_points: number;
    assessment_instance_score_perc: number;
  };
  getSubmittedAnswer: (variant: any) => object;
  variant: { true_answer: { c: number } };
  siteUrl: string;
  baseUrl: string;
};

const SERVICE_TOKEN = 'course-agent-service-token-for-tests-0123456789';

function post(url: string, headers: Record<string, string>, body: unknown = {}) {
  return fetch(url, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function getRows(url: string, headers: Record<string, string>, body: unknown) {
  const res = await post(url, headers, body);
  assert.equal(res.status, 200, await res.clone().text());
  assert.equal(res.headers.get('content-type'), 'application/x-ndjson');
  const text = await res.text();
  return text
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

/** Headers for the course agent service acting in a new conversation of this user. */
async function conversationHeaders(user_id: string) {
  const { agent_conversation_id } = await insertCourseAgentConversation({
    course_id: '1',
    user_id,
    agent_conversation_id: crypto.randomUUID(),
    title: 'Test',
  });
  return {
    Authorization: `Bearer ${SERVICE_TOKEN}`,
    'X-Course-Agent-Conversation': agent_conversation_id,
  };
}

async function insertStaff(
  uid: string,
  course_role: 'Owner' | 'Editor',
  /** Course instances where the user gets Student Data Viewer. */
  studentDataCourseInstanceIds: string[] = [],
) {
  const user = await insertCoursePermissionsByUserUid({
    course_id: '1',
    uid,
    course_role,
    authn_user_id: '1',
  });
  for (const course_instance_id of studentDataCourseInstanceIds) {
    await insertCourseInstancePermissions({
      course_id: '1',
      course_instance_id,
      user_id: user.id,
      course_instance_role: 'Student Data Viewer',
      authn_user_id: '1',
    });
  }
  return user;
}

async function staffHeaders(...args: Parameters<typeof insertStaff>) {
  const user = await insertStaff(...args);
  return await conversationHeaders(user.id);
}

async function courseInstanceId(shortName: string) {
  const courseInstance = await selectOptionalCourseInstanceByShortName({
    course: { id: '1' },
    shortName,
  });
  assert.isNotNull(courseInstance);
  return courseInstance.id;
}

const STUDENT_DATA_DATASETS = Object.entries(COURSE_DATA_DATASETS)
  .filter(([, dataset]) => isStudentData(dataset))
  .map(([name]) => name);

describe('course agent tools', { timeout: 60_000, concurrent: false }, function () {
  let dataUrl: string;
  let owner: Record<string, string>;
  // The exam attempt below is in Sp15.
  let sp15Id: string;
  let publicId: string;

  const originalConfig = {
    isEnterprise: config.isEnterprise,
    courseAgentServiceUrl: config.courseAgentServiceUrl,
    courseAgentServiceToken: config.courseAgentServiceToken,
    features: config.features,
  };

  beforeAll(async () => {
    // Enterprise routes must be mounted before starting the test server.
    Object.assign(config, {
      isEnterprise: true,
      courseAgentServiceUrl: 'http://course-agent.test',
      courseAgentServiceToken: [SERVICE_TOKEN],
      features: { ...config.features, 'course-agent': true },
    });
    await helperServer.before()();
    sp15Id = await courseInstanceId('Sp15');
    publicId = await courseInstanceId('public');
  });

  afterAll(helperServer.after);
  afterAll(() => {
    Object.assign(config, originalConfig);
  });

  helperExam.startExam(locals, 'exam1-automaticTestSuite');

  describe('grade a submission so every dataset has rows', function () {
    it('sets up the submission', function () {
      locals.shouldHaveButtons = ['grade', 'save'];
      locals.postAction = 'grade';
      locals.question = helperExam.exam1AutomaticTestSuite.keyedQuestions.addNumbers;
      locals.expectedResult = {
        submission_score: 1,
        submission_correct: true,
        instance_question_points: 5,
        instance_question_score_perc: 100,
        assessment_instance_points: 5,
        assessment_instance_score_perc: (5 / helperExam.exam1AutomaticTestSuite.maxPoints) * 100,
      };
      locals.getSubmittedAnswer = (variant) => ({ c: variant.true_answer.c });
    });
    helperQuestion.getInstanceQuestion(locals);
    helperQuestion.postInstanceQuestion(locals);
    helperQuestion.checkQuestionScore(locals);
  });

  test('the dataset list identifies array element types', () => {
    assert.include(courseDataSchema().description, 'user_ids (array of string)');
  });

  test('every dataset returns rows that match its schema exactly', async function () {
    dataUrl = `${locals.baseUrl}/course/1/course_agent/tools/get_course_data`;
    owner = await staffHeaders('owner@example.com', 'Owner', [sp15Id]);
    // The graded submission gives the attempt and submission datasets their rows; the rest need
    // rows of their own.
    const [variant] = await getRows(`${dataUrl}/variants`, owner, { select: ['id', 'user_id'] });
    await insertIssue({
      variantId: z.string().parse(variant.id),
      studentMessage: 'Error grading submission',
      instructorMessage: 'ValueError: could not convert string to float',
      manuallyReported: false,
      courseCaused: true,
      courseData: {},
      systemData: {
        courseErrData: { outputBoth: 'Traceback (most recent call last):\nValueError' },
      },
      userId: z.string().parse(variant.user_id),
      authnUserId: z.string().parse(variant.user_id),
    });
    const courseInstance = await selectCourseInstanceById(sp15Id);
    const [student] = await generateAndEnrollUsers({ count: 1, course_instance_id: sp15Id });
    const groupAssessment = await selectAssessmentByShortName({
      course_instance_id: sp15Id,
      short_name: 'exam14-groupWork',
    });
    await createGroup({
      course_instance: courseInstance,
      assessment: groupAssessment,
      group_name: 'GroupOtter',
      uids: [student.uid],
      authn_user_id: '1',
      authzData: dangerousFullSystemAuthz(),
    });
    const enrollments = (
      await selectUsersAndEnrollmentsByUidsInCourseInstance({
        uids: [student.uid],
        courseInstance,
        requiredRole: ['System'],
        authzData: dangerousFullSystemAuthz(),
      })
    ).map(({ enrollment }) => enrollment);
    const [label] = await selectStudentLabelsInCourseInstance(courseInstance);
    await addLabelToEnrollments({ enrollments, label, authzData: dangerousFullSystemAuthz() });
    await createPublishingExtensionWithEnrollments({
      courseInstance,
      name: 'Makeup week',
      endDate: new Date('2401-01-01T00:00:00Z'),
      enrollments,
    });
    const invitedUid = 'invited-student@example.com';
    await inviteStudentByUid({
      uid: invitedUid,
      courseInstance,
      requiredRole: ['System'],
      authzData: dangerousFullSystemAuthz(),
    });
    const returned: string[] = [];
    for (const [name, dataset] of Object.entries(COURSE_DATA_DATASETS)) {
      const rows = await getRows(`${dataUrl}/${name}`, owner, {
        select: Object.keys(dataset.schema.shape),
      });
      assert.isNotEmpty(rows, name);
      for (const row of rows) dataset.schema.strict().parse(row);
      if (name === 'students') {
        assert.deepInclude(
          rows.find((row) => row.user_id === student.id),
          {
            name: student.name,
            uid: student.uid,
            uin: student.uin,
            email: student.email,
          },
        );
        assert.deepInclude(
          rows.find((row) => row.uid === invitedUid),
          { user_id: null, uid: invitedUid },
        );
      } else {
        returned.push(JSON.stringify(rows));
      }
    }
    const identities = z
      .array(z.string())
      .parse([
        config.authUid,
        config.authName,
        student.uid,
        student.name,
        student.email,
        invitedUid,
      ]);
    for (const identity of identities) assert.notInclude(returned.join('\n'), identity);
  });

  test('filters assessments and their submissions by short name', async function () {
    const shortName = 'exam1-automaticTestSuite';
    const assessments = await getRows(`${dataUrl}/assessments`, owner, {
      select: ['id', 'short_name'],
      filters: [
        { column: 'course_instance_short_name', op: 'eq', value: 'Sp15' },
        { column: 'short_name', op: 'eq', value: shortName },
      ],
    });
    assert.lengthOf(assessments, 1);
    assert.equal(assessments[0].short_name, shortName);

    const submissions = await getRows(`${dataUrl}/submissions`, owner, {
      select: ['assessment_id', 'assessment_short_name'],
      filters: [
        { column: 'course_instance_short_name', op: 'eq', value: 'Sp15' },
        { column: 'assessment_short_name', op: 'eq', value: shortName },
      ],
      order: [{ column: 'assessment_short_name', direction: 'asc' }],
    });
    assert.deepEqual(submissions, [
      { assessment_id: assessments[0].id, assessment_short_name: shortName },
    ]);
  });

  test('filters, select, order, and limit narrow the rows', async function () {
    const [submission] = await getRows(`${dataUrl}/submissions`, owner, {
      select: ['id', 'user_id', 'submitted_by_user_id', 'mode', 'submitted_answer'],
    });
    assert.equal(submission.submitted_by_user_id, submission.user_id);
    assert.deepEqual(submission.submitted_answer, { c: locals.variant.true_answer.c });
    const rows = await getRows(`${dataUrl}/submissions`, owner, {
      filters: [
        { column: 'id', op: 'eq', value: submission.id },
        { column: 'score', op: 'gte', value: 1 },
        { column: 'correct', op: 'eq', value: true },
      ],
      select: ['id', 'score'],
      order: [{ column: 'id', direction: 'desc' }],
      limit: 5,
    });
    assert.deepEqual(rows, [{ id: submission.id, score: 1 }]);

    const none = await getRows(`${dataUrl}/submissions`, owner, {
      filters: [{ column: 'score', op: 'lt', value: 0 }],
      select: ['id'],
    });
    assert.isEmpty(none);

    const listed = await getRows(`${dataUrl}/submissions`, owner, {
      filters: [
        { column: 'id', op: 'in', value: [submission.id, '0'] },
        { column: 'mode', op: 'in', value: [submission.mode, 'Public'] },
      ],
      select: ['id'],
    });
    assert.deepEqual(listed, [{ id: submission.id }]);
  });

  function studentsMatchingUid(op: 'like' | 'ilike', value: string) {
    return getRows(`${dataUrl}/students`, owner, {
      select: ['uid'],
      filters: [{ column: 'uid', op, value }],
    });
  }

  test('like matches wildcard patterns case-sensitively', async function () {
    assert.deepEqual(await studentsMatchingUid('like', 'inv_ted-%'), [
      { uid: 'invited-student@example.com' },
    ]);
    assert.isEmpty(await studentsMatchingUid('like', 'INV_TED-%'));
  });

  test('ilike matches wildcard patterns regardless of case', async function () {
    assert.deepEqual(await studentsMatchingUid('ilike', 'INV_TED-%'), [
      { uid: 'invited-student@example.com' },
    ]);
    assert.isEmpty(await studentsMatchingUid('ilike', 'invited'));
  });

  test('groups and assessment_instances track current members and exclude soft-deleted groups', async function () {
    const courseInstance = await selectCourseInstanceById(sp15Id);
    const assessment = await selectAssessmentByShortName({
      course_instance_id: sp15Id,
      short_name: 'exam14-groupWork',
    });
    const [member] = await generateAndEnrollUsers({ count: 1, course_instance_id: sp15Id });
    const group = await createGroup({
      course_instance: courseInstance,
      assessment,
      group_name: 'deletedGroupTest',
      uids: [member.uid],
      authn_user_id: '1',
      authzData: dangerousFullSystemAuthz(),
    });
    const instanceId = await makeAssessmentInstance({
      assessment,
      user_id: member.id,
      authn_user_id: '1',
      mode: 'Public',
      time_limit_min: null,
      date: new Date(),
      client_fingerprint_id: null,
    });
    const groupByIdQuery = {
      select: ['id', 'name', 'user_ids'],
      filters: [{ column: 'id', op: 'eq', value: group.id }],
    };
    const groupByMemberQuery = {
      select: ['id', 'name', 'user_ids', 'assessment_short_name'],
      filters: [{ column: 'user_ids', op: 'contains', value: member.id }],
    };
    const instanceQuery = {
      select: ['id', 'group_id', 'user_id'],
      filters: [{ column: 'id', op: 'eq', value: instanceId }],
    };
    const questionsQuery = {
      select: ['assessment_instance_id'],
      filters: [{ column: 'assessment_instance_id', op: 'eq', value: instanceId }],
    };

    assert.deepEqual(await getRows(`${dataUrl}/groups`, owner, groupByMemberQuery), [
      {
        id: group.id,
        name: 'deletedGroupTest',
        user_ids: [member.id],
        assessment_short_name: assessment.short_name,
      },
    ]);
    assert.deepEqual(await getRows(`${dataUrl}/assessment_instances`, owner, instanceQuery), [
      { id: instanceId, group_id: group.id, user_id: null },
    ]);
    assert.isNotEmpty(await getRows(`${dataUrl}/instance_questions`, owner, questionsQuery));

    await removeUserFromGroup({
      assessmentId: assessment.id,
      groupId: group.id,
      userId: member.id,
      authnUserId: '1',
    });
    assert.deepEqual(await getRows(`${dataUrl}/groups`, owner, groupByIdQuery), [
      { id: group.id, name: 'deletedGroupTest', user_ids: [] },
    ]);
    assert.isEmpty(await getRows(`${dataUrl}/groups`, owner, groupByMemberQuery));

    await deleteGroup(assessment.id, group.id, '1');
    assert.isEmpty(await getRows(`${dataUrl}/groups`, owner, groupByIdQuery));
    assert.isEmpty(await getRows(`${dataUrl}/assessment_instances`, owner, instanceQuery));
    assert.isEmpty(await getRows(`${dataUrl}/instance_questions`, owner, questionsQuery));
  });

  test('invalid requests explain what is allowed', async function () {
    const select = ['id'];
    const cases = [
      ['/missing', { select }, 404, 'Unknown dataset "missing"'],
      ['/submissions', {}, 400, 'select'],
      [
        '/submissions',
        { select, filters: [{ column: 'nope', op: 'eq', value: 1 }] },
        400,
        '"score"',
      ],
      // `id` is a string in the API but a bigint in PostgreSQL, so it cannot be used with `like`.
      [
        '/submissions',
        { select, filters: [{ column: 'id', op: 'like', value: '%' }] },
        400,
        'Invalid option: expected one of "course_instance_short_name"|"assessment_short_name"|"qid"',
      ],
      // `qid` is a text column, but `ilike` requires a string pattern.
      [
        '/submissions',
        { select, filters: [{ column: 'qid', op: 'ilike', value: 1 }] },
        400,
        'Invalid input: expected string, received number',
      ],
      [
        '/submissions',
        { select, order: [{ column: 'score; DROP', direction: 'asc' }] },
        400,
        '"score"',
      ],
      [
        '/submissions',
        { select, filters: [{ column: 'score', op: 'lt', value: 'abc' }] },
        400,
        'invalid input syntax',
      ],
      ['/submissions', { select, filters: [{ column: 'id', op: 'in', value: [] }] }, 400, '>=1'],
      [
        '/submissions',
        { select, filters: [{ column: 'mode', op: 'in', value: ['Exam', 'exam'] }] },
        400,
        'invalid input value for enum',
      ],
      // The submissions dataset has no array columns, so it rejects `contains` as an invalid operator.
      [
        '/submissions',
        { select, filters: [{ column: 'score', op: 'contains', value: 1 }] },
        400,
        "Invalid discriminator value. Expected 'eq' | 'lt' | 'lte' | 'gt' | 'gte' | 'in'",
      ],
      // `contains` only accepts array columns. For the groups dataset, the only such column is user_ids.
      [
        '/groups',
        { select, filters: [{ column: 'id', op: 'contains', value: '1' }] },
        400,
        'Invalid input: expected "user_ids"',
      ],
      // Scalar comparison operators like `eq` cannot be used on the array column `user_ids`.
      [
        '/groups',
        { select, filters: [{ column: 'user_ids', op: 'eq', value: '1' }] },
        400,
        'Invalid option: expected one of "id"|"course_instance_id"',
      ],
    ] as const;
    for (const [path, body, status, message] of cases) {
      const res = await post(dataUrl + path, owner, body);
      assert.equal(res.status, status, path);
      assert.include((await res.json()).message, message);
    }
  });

  test('migrate_assessment_allow_access converts the rules as written', async function () {
    const url = `${locals.baseUrl}/course/1/course_agent/tools/migrate_assessment_allow_access`;
    const migrate = (allowAccess: unknown, fallbackReleaseDate = '2027-01-11T00:00:00') =>
      post(url, owner, { allowAccess, fallbackReleaseDate });

    const converted = await migrate([
      { uids: ['student@example.com'], credit: 100 },
      { credit: 100, endDate: '2027-02-01T23:59:59' },
    ]);
    assert.equal(converted.status, 200);
    const result = await converted.json();
    assert.deepEqual(result.accessControl, [
      {
        dateControl: {
          release: { date: '2027-01-11T00:00:00' },
          due: { date: '2027-02-01T23:59:59' },
        },
      },
    ]);
    assert.include(result.notes.join('\n'), 'UID-based rules');

    // The schema's defaults would let this convert to a rule that grants no access.
    const modeOnly = await (await migrate([{ mode: 'Exam' }])).json();
    assert.isNull(modeOnly.accessControl);
    assert.deepEqual(modeOnly.errors, ['Mode-only access rules are not supported.']);

    for (const [rules, message] of [
      [[{ credit: 100, enddate: '2027-02-01T23:59:59' }], 'enddate'],
      [
        [
          { credit: 100, endDate: 'invalid' },
          { active: false, endDate: 'zzzz' },
        ],
        'endDate',
      ],
      [
        [
          { credit: 100, endDate: '2027-02-01T24:00:00' },
          { active: false, endDate: '2027-03-01T23:59:59' },
        ],
        'endDate',
      ],
    ] as const) {
      const res = await migrate(rules);
      assert.equal(res.status, 400);
      assert.include((await res.json()).message, message);
    }

    const badFallback = await migrate([{ credit: 100 }], '2027-02-29T00:00:00');
    assert.equal(badFallback.status, 400);
    assert.include((await badFallback.json()).message, 'fallbackReleaseDate');
  });

  test('the course agent reads only its conversation course data, as the user', async function () {
    const editor = await staffHeaders('editor@example.com', 'Editor');
    const body = { select: ['id'] };
    const status = async (headers: Record<string, string>, url = `${dataUrl}/questions`) =>
      (await post(url, headers, body)).status;

    assert.isNotEmpty(await getRows(`${dataUrl}/questions`, owner, body));
    assert.equal(
      await status(
        owner,
        `${locals.baseUrl}/course/2/course_agent/tools/get_course_data/questions`,
      ),
      403,
    );
    assert.equal(await status(editor), 403);
    assert.equal(
      await status({ ...owner, 'X-Course-Agent-Conversation': crypto.randomUUID() }),
      403,
    );
    assert.equal(await status({ ...owner, Authorization: 'Bearer wrong' }), 401);
    await withConfig({ features: { 'course-agent': false } }, async () => {
      assert.equal(await status(owner), 403);
    });

    // A browser session can't reach the route through a path the service check doesn't match.
    const sessionOwner = await insertStaff('session-owner@example.com', 'Owner');
    await withUser(sessionOwner, async () => {
      const res = await fetch(`${locals.baseUrl}/course/1/COURSE_AGENT/tools/list_course_datasets`);
      assert.equal(res.status, 401);
    });
  });

  test('administrator access never applies, but institution administrators are owners', async function () {
    const body = { select: ['id'] };
    const adminUser = await getOrCreateUser({
      uid: 'admin@example.com',
      name: 'Admin',
      uin: 'admin',
      email: 'admin@example.com',
    });
    await execute(sql.insert_administrator, { user_id: adminUser.id });
    const admin = await conversationHeaders(adminUser.id);
    assert.equal((await post(`${dataUrl}/questions`, admin, body)).status, 403);

    const institutionAdmin = await getOrCreateUser({
      uid: 'institution-admin@example.com',
      name: 'Institution Admin',
      uin: 'institution-admin',
      email: 'institution-admin@example.com',
    });
    await ensureInstitutionAdministrator({
      user_id: institutionAdmin.id,
      institution_id: '1',
      authn_user_id: '1',
    });
    const institutionAdminHeaders = await conversationHeaders(institutionAdmin.id);
    assert.isNotEmpty(await getRows(`${dataUrl}/submissions`, institutionAdminHeaders, body));
  });

  test('student data comes only from course instances where the user can see it', async function () {
    const publicOnly = await staffHeaders('public-only@example.com', 'Owner', [publicId]);
    const noStudentData = await staffHeaders('no-student-data@example.com', 'Owner');
    const select = ['course_instance_id'];

    // Listed independently of isStudentData, so a dataset whose access changes is still checked.
    assert.includeMembers(STUDENT_DATA_DATASETS, [
      'assessment_instances',
      'instance_questions',
      'variants',
      'submissions',
      'students',
      'student_label_members',
      'publishing_extension_members',
      'groups',
    ]);
    for (const name of STUDENT_DATA_DATASETS) {
      const url = `${dataUrl}/${name}`;
      assert.isNotEmpty(await getRows(url, owner, { select }), name);

      assert.isEmpty(await getRows(url, publicOnly, { select }), name);
      const sp15Filter = [{ column: 'course_instance_id', op: 'eq', value: sp15Id }];
      assert.isEmpty(await getRows(url, publicOnly, { select, filters: sp15Filter }), name);

      const included = await post(url, publicOnly, { select });
      const notes = JSON.parse(
        decodeURIComponent(included.headers.get('X-Course-Data-Notes') ?? ''),
      ) as string[];
      assert.lengthOf(notes, 1, name);
      assert.include(notes[0], 'Student Data Viewer access: public. Not included: ', name);
      assert.include(notes[0], 'Sp15', name);

      const refused = await post(url, noStudentData, { select });
      assert.equal(refused.status, 403, name);
      assert.include((await refused.json()).message, 'Student Data Viewer');
    }

    const questions = await post(`${dataUrl}/questions`, noStudentData, { select: ['id'] });
    assert.equal(questions.status, 200);
    assert.isNull(questions.headers.get('X-Course-Data-Notes'));

    // As on the Issues page, an issue names its reporter only where the user can view student data.
    const sp15Issues = {
      select: ['user_id', 'variant_id'],
      filters: [{ column: 'course_instance_id', op: 'eq', value: sp15Id }],
    };
    const [visible] = await getRows(`${dataUrl}/issues`, owner, {
      ...sp15Issues,
      select: ['user_id', 'console_output'],
    });
    assert.isNotNull(visible.user_id);
    assert.equal(visible.console_output, 'Traceback (most recent call last):\nValueError');
    assert.deepEqual(await getRows(`${dataUrl}/issues`, publicOnly, sp15Issues), [
      { user_id: null, variant_id: null },
    ]);
  });

  test('a removed student data role applies to the next read', async function () {
    const user = await insertStaff('removed@example.com', 'Owner', [sp15Id]);
    const headers = await conversationHeaders(user.id);
    const body = { select: ['id'] };

    assert.isNotEmpty(await getRows(`${dataUrl}/submissions`, headers, body));
    await deleteCourseInstancePermissions({
      course_id: '1',
      course_instance_id: sp15Id,
      user_id: user.id,
      authn_user_id: '1',
    });
    assert.equal((await post(`${dataUrl}/submissions`, headers, body)).status, 403);
  });

  test('lists the actions the course agent can ask for', async function () {
    const res = await fetch(`${locals.baseUrl}/course/1/course_agent/tools/actions`, {
      headers: owner,
    });
    assert.equal(res.status, 200);
    const { actions } = await res.json();
    const timeLimit = actions.set_assessment_instance_time_limit.input;
    assert.include(timeLimit.required, 'assessment_short_name');

    // IDs are JSON strings, and descriptions on their fields are kept.
    assert.deepInclude(actions.close_issues.input.properties.issue_ids.items, {
      type: 'string',
      pattern: '^\\d+$',
    });
    assert.include(actions.close_issues.input.properties.issue_ids.description, 'Issues page');
  });

  test('runs an action as the conversation owner, and returns JSON on refusal or lost access', async function () {
    const actionsUrl = `${locals.baseUrl}/course/1/course_agent/tools/actions`;
    const [issue] = await getRows(`${dataUrl}/issues`, owner, { select: ['id'] });
    const input = { issue_ids: [issue.id] };

    const refused = await post(`${actionsUrl}/close_issues`, owner, {
      input: { issue_ids: [] },
    });
    assert.equal(refused.status, 400);
    assert.include((await refused.json()).message, 'issue_ids');

    // A browser session can't run an action, even through a path the service check doesn't match.
    const sessionOwner = await insertStaff('action-session-owner@example.com', 'Owner');
    await withUser(sessionOwner, async () => {
      const res = await post(
        `${locals.baseUrl}/course/1/COURSE_AGENT/tools/actions/close_issues`,
        {},
        { input },
      );
      assert.equal(res.status, 401);
    });

    // Losing course access returns JSON 403 rather than an HTML error page.
    const revoked = await getOrCreateUser({
      uid: 'action-revoked@example.com',
      name: 'Revoked User',
      uin: 'action-revoked',
      email: 'action-revoked@example.com',
    });
    const revokedHeaders = await conversationHeaders(revoked.id);
    const denied = await post(`${actionsUrl}/close_issues`, revokedHeaders, { input });
    assert.equal(denied.status, 403);
    assert.include((await denied.json()).message, 'course agent');

    const ran = await post(`${actionsUrl}/close_issues`, owner, { input });
    assert.equal(ran.status, 200);
    assert.equal((await ran.json()).summary, 'Closed 1 issue.');
  });

  describe('question previews', function () {
    let toolsUrl: string;
    let instructor: Record<string, string>;
    let studentVariantId: string;

    beforeAll(async () => {
      toolsUrl = `${locals.baseUrl}/course/1/course_agent/tools`;
      instructor = await staffHeaders('preview-owner@example.com', 'Owner', [sp15Id]);
      const [variant] = await getRows(`${toolsUrl}/get_course_data/variants`, instructor, {
        select: ['id'],
        filters: [{ column: 'qid', op: 'eq', value: 'addNumbers' }],
        limit: 1,
      });
      studentVariantId = z.string().parse(variant.id);
    });

    /** Opens a question for a conversation. `headers` holds only what Scout's browser gets. */
    async function openPreview(conversation: Record<string, string>, question: string) {
      const res = await post(`${toolsUrl}/preview_question`, conversation, { question });
      assert.equal(res.status, 200);
      const preview = QuestionPreviewResponseSchema.parse(await res.json());
      const { name, value } = preview.previewCookie;
      return {
        ...preview,
        url: `${locals.siteUrl}${preview.previewPath}`,
        headers: { Cookie: `${name}=${value}` },
      };
    }
    type Preview = Awaited<ReturnType<typeof openPreview>>;

    const view = ({ url, headers }: Preview) => fetchCheerio(url, { headers });
    const submit = ({ url, headers }: Preview, variantId: string, c: string) =>
      fetchCheerio(url, {
        method: 'POST',
        headers,
        body: new URLSearchParams({ __action: 'grade', __variant_id: variantId, c }),
      });

    test('Scout can check that a question accepts the right answer and rejects a wrong one', async () => {
      const preview = await openPreview(instructor, 'addNumbers');
      const scoreFor = async (choose: (sum: number) => number) => {
        const page = await view(preview);
        const [, a, b] = /a = (\d+)\$ and \$b = (\d+)/.exec(page.$('.question-body').text())!;
        const variantId = z.string().parse(page.$('input[name="__variant_id"]').val());
        const graded = await submit(preview, variantId, String(choose(Number(a) + Number(b))));
        return graded.$('.badge').first().text().trim();
      };
      assert.equal(await scoreFor((sum) => sum), '100%');
      assert.equal(await scoreFor((sum) => sum + 1), '0%');
    });

    test('Scout can see why a question it wrote does not load', async () => {
      const preview = await openPreview(instructor, 'brokenPrepare');
      const problem = 'missing required attribute "answers-name"';
      assert.include(preview.diagnostics[0].message, problem);
      assert.include((await view(preview)).$('.question-container').text(), problem);
    });

    test('Scout can see the images in a question', async () => {
      const preview = await openPreview(instructor, 'positionTimeGraph');
      const src = (await view(preview)).$('.question-body img').attr('src')!;
      const image = await fetch(new URL(src, preview.url), { headers: preview.headers });
      assert.equal(image.status, 200);
      assert.equal(image.headers.get('content-type'), 'image/png');
    });

    test('Scout is told to save a question before previewing it', async () => {
      const res = await post(`${toolsUrl}/preview_question`, instructor, { question: 'newDraft' });
      assert.equal(res.status, 404);
      assert.include((await res.json()).message, 'save and sync the changes first');
    });

    test("Scout sees a student's work only if the instructor can", async () => {
      const statuses = async (conversation: Record<string, string>) => {
        const { url, headers } = await openPreview(conversation, 'addNumbers');
        const page = await fetch(`${url}?variant_id=${studentVariantId}`, { headers });
        const file = await fetch(
          new URL(`generatedFilesQuestion/variant/${studentVariantId}/image.png`, url),
          { headers },
        );
        return { page: page.status, file: file.status };
      };
      assert.equal((await statuses(instructor)).page, 200);
      const noStudentData = await staffHeaders('preview-no-student-data@example.com', 'Owner');
      assert.deepEqual(await statuses(noStudentData), { page: 403, file: 403 });
    });

    test("Scout cannot answer for a student or change the instructor's own exam", async () => {
      const student = await submit(
        await openPreview(instructor, 'addNumbers'),
        studentVariantId,
        '999999',
      );
      assert.equal(student.status, 403);
      // The question is closed too, which is a different 403.
      assert.include(await student.text(), 'Access denied');

      // The default user took the exam.
      const { partialCredit1 } = helperExam.exam1AutomaticTestSuite.keyedQuestions;
      const examPage = await fetchCheerio(z.string().parse(partialCredit1.url));
      const examTaker = await staffHeaders(z.string().parse(config.authUid), 'Owner', [sp15Id]);
      const exam = await submit(
        await openPreview(examTaker, 'partialCredit1'),
        z.string().parse(examPage.$('input[name="__variant_id"]').val()),
        '999999',
      );
      assert.equal(exam.status, 403);
      assert.include(await exam.text(), 'Cannot submit to a variant from an assessment');
    });

    test('an open preview stops working when the instructor loses access to the course', async () => {
      const user = await insertStaff('preview-former-owner@example.com', 'Owner');
      const preview = await openPreview(await conversationHeaders(user.id), 'addNumbers');
      assert.equal((await view(preview)).status, 200);
      await deleteCoursePermissions({ course_id: '1', user_id: user.id, authn_user_id: '1' });
      assert.equal((await view(preview)).status, 403);
    });

    test('a question page Scout opens cannot change the course or read its data', async () => {
      const { url, headers } = await openPreview(instructor, 'addNumbers');
      const page = await fetch(url, { headers });
      assert.equal(page.status, 200);
      assert.isNull(page.headers.get('set-cookie'));

      // Actions rely on the Worker for approval, so the browser must never reach them.
      assert.equal((await fetch(`${toolsUrl}/actions`, { headers })).status, 401);
      assert.equal((await post(`${toolsUrl}/get_course_data/questions`, headers)).status, 401);
      const otherCourse = url.replace('/course/1/', '/course/2/');
      assert.equal((await fetch(otherCourse, { headers })).status, 403);
    });

    test("Scout's previews are limited without using up the instructor's page loads", async () => {
      const uid = 'preview-limited@example.com';
      const preview = await openPreview(await staffHeaders(uid, 'Owner'), 'addNumbers');
      const instructorPage = preview.url.replace('/course_agent/tools/preview/', '/');

      // Keep these requests in one minute, and out of the counts of earlier runs.
      const dateNow = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
      const cacheKeyPrefix = `${config.cacheKeyPrefix}test:${crypto.randomUUID()}:`;
      try {
        // The first load only connects to Redis, so it isn't counted.
        await withConfig({ questionRenderLimitPerMinute: 2 }, () => view(preview));
        await withConfig({ questionRenderLimitPerMinute: 2, cacheKeyPrefix }, async () => {
          const page = await view(preview);
          const variantId = z.string().parse(page.$('input[name="__variant_id"]').val());
          // The preview redirects to the graded question, which is the third request.
          const graded = await submit(preview, variantId, '1');
          assert.equal(graded.status, 429);
          assert.include(await graded.text(), 'Answers you already submitted are saved');
          const refused = await submit(preview, variantId, '1');
          assert.include(await refused.text(), 'this answer was not submitted');

          await withUser({ uid, name: uid, uin: null }, async () => {
            assert.equal((await fetch(instructorPage)).status, 200);
          });
        });
      } finally {
        dateNow.mockRestore();
      }
    });

    test('nobody can open a preview without its cookie', async () => {
      const { url, headers } = await openPreview(instructor, 'addNumbers');
      const other = await openPreview(instructor, 'positionTimeGraph');
      assert.equal((await fetch(other.url, { headers })).status, 403);
      assert.equal((await fetch(url)).status, 401);
      assert.equal((await fetch(url, { headers: { Cookie: `${headers.Cookie}x` } })).status, 401);
    });
  });
});
