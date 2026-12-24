import * as cheerio from 'cheerio';
import { type AnyNode } from 'domhandler';
import superjson from 'superjson';
import { afterAll, assert, beforeAll, describe, expect, test } from 'vitest';

import * as sqldb from '@prairielearn/postgres';

import { gradeAllAssessmentInstances } from '../lib/assessment.js';
import { b64EncodeUnicode } from '../lib/base64-util.js';
import { config } from '../lib/config.js';
import { InstanceQuestionSchema, RubricItemSchema } from '../lib/db-types.js';
import { insertRubricGrading } from '../lib/manualGrading.js';
import { selectJobSequenceStatus } from '../lib/server-jobs.js';
import { updateAssessmentInstancesTimeLimit } from '../models/assessment-instance.js';
import { selectAssessmentByTid } from '../models/assessment.js';
import {
  insertCourseInstancePermissions,
  insertCoursePermissionsByUserUid,
} from '../models/course-permissions.js';
import { createAssessmentQuestionTrpcClient } from '../trpc/assessmentQuestion/client.js';

import {
  type User,
  assertAlert,
  parseInstanceQuestionId,
  saveOrGrade,
  setUser,
} from './helperClient.js';
import * as helperServer from './helperServer.js';

const sql = sqldb.loadSqlEquiv(import.meta.url);

/** Polls a background job sequence until it leaves the "Running" state. */
async function waitForJobSequence(jobSequenceId: string): Promise<void> {
  for (let i = 0; i < 100; i++) {
    const { status } = await selectJobSequenceStatus(jobSequenceId);
    if (status !== 'Running') return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Job sequence ${jobSequenceId} did not finish in time`);
}

const siteUrl = 'http://localhost:' + config.serverPort;
const baseUrl = siteUrl + '/pl';
const defaultUser: User = {
  authUid: config.authUid,
  authName: config.authName,
  authUin: config.authUin,
};

type MockUser = User & {
  id?: string;
  authUid: string;
};

interface RubricItem {
  id?: string;
  points: number;
  description: string;
  explanation?: string;
  grader_note?: string;
  always_show_to_students: boolean;
  depth?: number;
  is_group?: boolean;
  selection_rule?: 'up_to_one' | 'exactly_one' | 'at_least_one';
  description_render?: string;
  explanation_render?: string;
  grader_note_render?: string;
}

const mockStudents: MockUser[] = [
  { authUid: 'student1', authName: 'Student User 1', authUin: '00000001' },
  { authUid: 'student2', authName: 'Student User 2', authUin: '00000002' },
  { authUid: 'student3', authName: 'Student User 3', authUin: '00000003' },
  { authUid: 'student4', authName: 'Student User 4', authUin: '00000004' },
];

const mockStaff: MockUser[] = [
  { authUid: 'staff1', authName: 'Staff User 1', authUin: 'STAFF001' },
  { authUid: 'staff2', authName: 'Staff User 2', authUin: 'STAFF002' },
  { authUid: 'staff3', authName: 'Staff User 3', authUin: 'STAFF003' },
  { authUid: 'staff4', authName: 'Staff User 4', authUin: 'STAFF004' },
];
const mockStaffNoStudentPermission = {
  authUid: 'staff5',
  authName: 'Staff User 5',
  authUin: 'STAFF005',
};

const assessmentTitle = 'Homework for Internal, External, Manual grading methods';
const manualGradingQuestionTitle = 'Manual Grading: Fibonacci function, file upload';

/**
 * @param user student or instructor user to load page by
 * @returns "Homework for Internal, External, Manual grading methods" page text
 */
async function loadHomeworkPage(user: User): Promise<string> {
  setUser(user);
  const studentCourseInstanceUrl = baseUrl + '/course_instance/1';
  const courseInstanceBody = await (await fetch(studentCourseInstanceUrl)).text();
  const $courseInstancePage = cheerio.load(courseInstanceBody);
  const hm9InternalExternalManualUrl =
    siteUrl + $courseInstancePage(`a:contains("${assessmentTitle}")`).attr('href');
  const res = await fetch(hm9InternalExternalManualUrl);
  assert.equal(res.ok, true);
  return res.text();
}

/**
 * @param user student or instructor user to load page by
 * @returns student URL for manual grading question
 */
async function loadHomeworkQuestionUrl(user: User): Promise<string> {
  const hm1Body = await loadHomeworkPage(user);
  const $hm1Body = cheerio.load(hm1Body);
  return siteUrl + $hm1Body(`a:contains("${manualGradingQuestionTitle}")`).attr('href');
}

/**
 * Gets the score text for the first submission panel on the page.
 */
function getLatestSubmissionStatus($: cheerio.CheerioAPI): string {
  return $('[data-testid="submission-status"] .badge').first().text();
}

let iqUrl: string, iqId: string | number;
let assessmentId: string;
let assessmentsUrl: string;
let manualGradingAssessmentUrl: string;
let manualGradingAssessmentQuestionUrl: string;
let manualGradingIQUrl: string;
let manualGradingNextUngradedUrl: string;
let $manualGradingPage: cheerio.CheerioAPI;
let score_percent: number, score_points: number, adjust_points: number | null;
let feedback_note: string;
let rubric_items: RubricItem[] | undefined;
let selected_rubric_items: number[] | undefined;

async function submitGradeForm(
  method: 'rubric' | 'points' | 'percentage' = 'rubric',
  extraRubricItemIds: string[] = [],
): Promise<Response> {
  const manualGradingIQPage = await (await fetch(manualGradingIQUrl)).text();
  const $manualGradingIQPage = cheerio.load(manualGradingIQPage);
  const form = $manualGradingIQPage('form[name=manual-grading-form]');
  const params = new URLSearchParams({
    __action: 'add_manual_grade',
    __csrf_token: form.find('input[name=__csrf_token]').attr('value') || '',
    submission_id: form.find('input[name=submission_id]').attr('value') || '',
    modified_at: form.find('input[name=modified_at]').attr('value') || '',
    score_manual_points: (method === 'points' ? score_points : score_points - 1).toString(),
    score_manual_percent: (method === 'percentage' ? score_percent : score_percent - 10).toString(),
    submission_note: feedback_note,
  });
  if (adjust_points) params.append('score_manual_adjust_points', adjust_points.toString());
  (selected_rubric_items || [])
    .map((index) => rubric_items?.[index].id)
    .forEach((id) => {
      assert(id);
      params.append('rubric_item_selected_manual', id);
    });
  extraRubricItemIds.forEach((id) => params.append('rubric_item_selected_manual', id));
  if (method === 'percentage') params.append('use_score_perc', 'on');
  return await fetch(manualGradingIQUrl, {
    method: 'POST',
    headers: { 'Content-type': 'application/x-www-form-urlencoded' },
    body: params,
  });
}

async function createTrpcClient(assessmentQuestionUrl: string) {
  // Fetch the page to get the CSRF token from hydration data
  const pageResponse = await fetch(assessmentQuestionUrl);
  const pageHtml = await pageResponse.text();
  const $ = cheerio.load(pageHtml);

  // Extract trpcCsrfToken from the hydration data
  const dataScript = $(
    'script[data-component-props][data-component="AssessmentQuestionManualGrading"]',
  );
  const propsJson = dataScript.text();
  const props = superjson.parse<{ trpcCsrfToken: string }>(propsJson);
  const trpcCsrfToken = props.trpcCsrfToken;

  // Extract IDs from the manual grading page URL to construct the scope-level tRPC URL.
  const pageUrl = new URL(assessmentQuestionUrl);
  const match = pageUrl.pathname.match(
    /\/pl\/course_instance\/(\d+)\/instructor\/assessment\/(\d+)\/manual_grading\/assessment_question\/(\d+)/,
  );
  if (!match) throw new Error(`Cannot parse assessment question URL: ${assessmentQuestionUrl}`);
  const [, courseInstanceId, assessmentId, assessmentQuestionId] = match;

  return createAssessmentQuestionTrpcClient({
    csrfToken: trpcCsrfToken,
    courseInstanceId,
    assessmentId,
    assessmentQuestionId,
    urlBase: pageUrl.origin,
  });
}

async function loadInstances(assessmentQuestionUrl: string) {
  const client = await createTrpcClient(assessmentQuestionUrl);
  return await client.manualGrading.instances.query();
}

function checkGradingResults(assigned_grader: MockUser, grader: MockUser): void {
  test('manual grading page for instance question lists updated values', async () => {
    setUser(defaultUser);
    const manualGradingIQPage = await (await fetch(manualGradingIQUrl)).text();
    const $manualGradingIQPage = cheerio.load(manualGradingIQPage);
    const form = $manualGradingIQPage('form[name=manual-grading-form]');
    // The percentage input is not checked because its value is updated via client-side JS, which is
    // currently not supported by the test suite
    assert.equal(form.find('input[name=score_manual_points]').val(), score_points.toString());
    assert.equal(form.find('textarea').text(), feedback_note);

    if (rubric_items) {
      rubric_items.forEach((item, index) => {
        assert.isDefined(selected_rubric_items);
        const checkbox = form.find(`.js-selectable-rubric-item[value="${item.id}"]`);
        assert.equal(checkbox.length, 1);
        assert.equal(checkbox.is(':checked'), selected_rubric_items.includes(index));
      });
      assert.equal(
        form.find('input[name=score_manual_adjust_points]').val(),
        (adjust_points ?? '').toString(),
      );
    } else {
      assert.equal(form.find('.js-selectable-rubric-item').length, 0);
      assert.equal(form.find('input[name=score_manual_adjust_points]').length, 0);
    }
  });

  test('manual grading page for assessment question lists updated values', async () => {
    setUser(defaultUser);
    const instanceList = await loadInstances(manualGradingAssessmentQuestionUrl);
    assert.lengthOf(instanceList, 1);
    assert.equal(instanceList[0].instance_question.id, iqId);
    assert.isNotOk(instanceList[0].instance_question.requires_manual_grading);
    assert.equal(instanceList[0].instance_question.assigned_grader, assigned_grader.id);
    assert.equal(instanceList[0].assigned_grader_name, assigned_grader.authName);
    assert.equal(instanceList[0].instance_question.last_grader, grader.id);
    assert.equal(instanceList[0].last_grader_name, grader.authName);
    assert.closeTo(instanceList[0].instance_question.score_perc!, score_percent, 0.01);
    assert.closeTo(instanceList[0].instance_question.points!, score_points, 0.01);
    assert.closeTo(instanceList[0].instance_question.manual_points!, score_points, 0.01);
    assert.closeTo(instanceList[0].instance_question.auto_points!, 0, 0.01);
  });

  test('assessments listing page should not show manual grading badge after grading', async () => {
    setUser(defaultUser);
    const res = await fetch(assessmentsUrl);
    assert.equal(res.ok, true);
    const $ = cheerio.load(await res.text());
    const row = $(`tr:contains("${assessmentTitle}")`);
    assert.equal(row.length, 1);
    const badge = row.find('[data-testid="manual-grading-badge"]');
    assert.equal(badge.length, 0);
  });

  test('manual grading page for assessment does NOT show graded instance for grading', async () => {
    setUser(mockStaff[0]);
    const manualGradingPage = await (await fetch(manualGradingAssessmentUrl)).text();
    $manualGradingPage = cheerio.load(manualGradingPage);
    const row = $manualGradingPage(`tr:contains("${manualGradingQuestionTitle}")`);
    assert.equal(row.length, 1);
    const count = row.find('td[data-testid="iq-to-grade-count"]').text().replaceAll(/\s/g, '');
    assert.equal(count, '0/1');
    const nextButton = row.find('.btn:contains("next submission")');
    assert.equal(nextButton.length, 0);
  });

  test('next ungraded button should point to general page after grading', async () => {
    setUser(mockStaff[0]);
    let nextUngraded = await fetch(manualGradingNextUngradedUrl, { redirect: 'manual' });
    assert.equal(nextUngraded.status, 302);
    assert.equal(
      nextUngraded.headers.get('location'),
      new URL(manualGradingAssessmentQuestionUrl).pathname,
    );
    setUser(mockStaff[1]);
    nextUngraded = await fetch(manualGradingNextUngradedUrl, { redirect: 'manual' });
    assert.equal(nextUngraded.status, 302);
    assert.equal(
      nextUngraded.headers.get('location'),
      new URL(manualGradingAssessmentQuestionUrl).pathname,
    );
  });

  test('student view should have the new score/feedback/rubric', async () => {
    iqUrl = await loadHomeworkQuestionUrl(mockStudents[0]);
    const questionsPage = await (await fetch(iqUrl)).text();
    const $questionsPage = cheerio.load(questionsPage);
    const feedbackBlock = $questionsPage('[data-testid="submission-with-feedback"]').first();

    assert.equal(
      getLatestSubmissionStatus($questionsPage),
      `manual grading: ${Math.floor(score_percent)}%`,
    );
    assert.equal(
      $questionsPage(
        '#question-score-panel tr:contains("Total points") [data-testid="awarded-points"]',
      )
        .first()
        .text()
        .trim(),
      `${score_points}`,
    );
    assert.equal(
      feedbackBlock.find('[data-testid="feedback-body"]').first().text().trim(),
      feedback_note,
    );

    if (!rubric_items) {
      const container = feedbackBlock.find('[data-testid^="rubric-item-container-"]');
      assert.equal(container.length, 0);
    } else {
      rubric_items.forEach((item, index) => {
        assert.isDefined(selected_rubric_items);
        const container = feedbackBlock.find(`[data-testid="rubric-item-container-${item.id}"]`);
        if (item.always_show_to_students || selected_rubric_items.includes(index)) {
          assert.equal(container.length, 1);
          assert.equal(
            container.find('input[type="checkbox"]').is(':checked'),
            selected_rubric_items.includes(index),
          );
          assert.equal(
            container.find('[data-testid="rubric-item-points"]').text().trim(),
            `[${item.points >= 0 ? '+' : ''}${item.points}]`,
          );
          assert.equal(
            container.find('[data-testid="rubric-item-description"]').html()?.trim(),
            item.description_render ?? item.description,
          );
          if (item.explanation) {
            assert.equal(
              container
                .find('[data-testid="rubric-item-explanation"]')
                .attr('data-bs-content')
                ?.trim(),
              item.explanation_render ?? `<p>${item.explanation}</p>`,
            );
          } else {
            assert.equal(container.find('[data-testid="rubric-item-explanation"]').length, 0);
          }
        } else {
          assert.equal(container.length, 0);
        }
      });
    }
    if (adjust_points) {
      assert.equal(
        feedbackBlock.find('[data-testid="rubric-adjust-points"]').text().trim(),
        `[${adjust_points >= 0 ? '+' : ''}${adjust_points}]`,
      );
    } else {
      assert.equal(feedbackBlock.find('[data-testid="rubric-adjust-points"]').length, 0);
    }
  });
}

function checkSettingsResults(
  starting_points: number,
  min_points: number,
  max_extra_points: number,
  grader_guidelines: string,
): void {
  test('rubric settings modal should update with new values', async () => {
    const manualGradingIQPage = await (await fetch(manualGradingIQUrl)).text();
    const $manualGradingIQPage = cheerio.load(manualGradingIQPage);
    const form = $manualGradingIQPage('#rubric-editor');

    assert.equal(form.find('input[name="starting_points"]').val(), starting_points.toString());
    assert.equal(form.find('input[name="max_extra_points"]').val(), max_extra_points.toString());
    assert.equal(form.find('input[name="min_points"]').val(), min_points.toString());
    assert.equal(form.find('textarea[name="grader_guidelines"]').val(), grader_guidelines);

    const idFields = form.find('input[name^="rubric_item"][name$="[id]"]');

    assert.isDefined(rubric_items);
    rubric_items.forEach((item, index) => {
      const idField = $manualGradingIQPage(idFields.get(index));
      assert.equal(idField.length, 1);
      if (!item.id) {
        item.id = idField.attr('value');
      }
      assert.equal(idField.val(), item.id);
      assert.equal(idField.attr('name'), `rubric_item[${item.id}][id]`);

      const points = form.find(`[name="rubric_item[${item.id}][points]"]`);
      assert.equal(points.val(), item.points.toString());
      const description = form.find(`[name="rubric_item[${item.id}][description]"]`);
      assert.equal(description.val(), item.description);
      const explanation = form.find(`[name="rubric_item[${item.id}][explanation]"]`);
      assert.equal(explanation.val() ?? '', b64EncodeUnicode(item.explanation ?? ''));
      const graderNote = form.find(`[name="rubric_item[${item.id}][grader_note]"]`);
      assert.equal(graderNote.val() ?? '', b64EncodeUnicode(item.grader_note ?? ''));
      const always_show_to_students = form.find(
        `[name="rubric_item[${item.id}][always_show_to_students]"]`,
      );
      assert.equal(always_show_to_students.val(), item.always_show_to_students ? 'true' : 'false');
    });
  });

  test('grading panel should have proper values for rubric', async () => {
    const manualGradingIQPage = await (await fetch(manualGradingIQUrl)).text();
    const $manualGradingIQPage = cheerio.load(manualGradingIQPage);
    const form = $manualGradingIQPage('form[name=manual-grading-form]');

    assert.isDefined(rubric_items);
    rubric_items.forEach((item) => {
      const checkbox = form.find(`.js-selectable-rubric-item[value="${item.id}"]`);
      assert.equal(checkbox.length, 1);
      const container = checkbox.parents('.js-selectable-rubric-item-label');
      assert.equal(container.length, 1);
      assert.equal(
        container.find('[data-testid="rubric-item-points"]').text().trim(),
        `[${item.points >= 0 ? '+' : ''}${item.points}]`,
      );
      assert.equal(
        container.find('[data-testid="rubric-item-description"]').html()?.trim(),
        item.description_render ?? item.description,
      );
      assert.equal(
        container.find('[data-testid="rubric-item-explanation"]').html()?.trim(),
        item.explanation_render ?? (item.explanation ? `<p>${item.explanation}</p>` : ''),
      );
      assert.equal(
        container.find('[data-testid="rubric-item-grader-note"]').html()?.trim(),
        item.grader_note_render ?? (item.grader_note ? `<p>${item.grader_note}</p>` : ''),
      );
    });
  });
}

function buildRubricSettingsPayload({
  manualGradingIQPage,
  replace_auto_points,
  starting_points,
  min_points,
  max_extra_points,
  rubric_items,
  grader_guidelines,
}: {
  manualGradingIQPage: string;
  replace_auto_points: boolean;
  starting_points: number;
  min_points: number;
  max_extra_points: number;
  rubric_items: RubricItem[];
  grader_guidelines?: string;
}) {
  const $manualGradingIQPage = cheerio.load(manualGradingIQPage);
  const form = $manualGradingIQPage('#rubric-editor');
  return {
    __csrf_token: form.find('input[name=__csrf_token]').attr('value') || '',
    __action: form.find('input[name=__action]').attr('value') || '',
    modified_at: form.find('input[name=modified_at]').attr('value') || '',
    use_rubric: true,
    replace_auto_points,
    starting_points,
    min_points,
    max_extra_points,
    grader_guidelines: grader_guidelines || '',
    rubric_items: rubric_items.map(
      (
        {
          description_render: _description_render,
          explanation_render: _explanation_render,
          grader_note_render: _grader_note_render,
          ...item
        },
        idx,
      ) => ({
        order: idx,
        ...item,
      }),
    ),
  };
}

describe('Manual Grading', { timeout: 80_000, concurrent: false }, function () {
  beforeAll(helperServer.before());

  afterAll(helperServer.after);

  beforeAll(async () => {
    const assessment = await selectAssessmentByTid({
      course_instance_id: '1',
      tid: 'hw9-internalExternalManual',
    });
    assessmentId = assessment.id;
    assessmentsUrl = `${baseUrl}/course_instance/1/instructor/instance_admin/assessments`;
    manualGradingAssessmentUrl = `${baseUrl}/course_instance/1/instructor/assessment/${assessment.id}/manual_grading`;
  });

  beforeAll(async () => {
    await Promise.all(
      mockStaff.map(async (staff) => {
        const { id } = await insertCoursePermissionsByUserUid({
          course_id: '1',
          uid: staff.authUid,
          course_role: 'None',
          authn_user_id: '1',
        });
        staff.id = id;
        await insertCourseInstancePermissions({
          course_id: '1',
          user_id: staff.id,
          course_instance_id: '1',
          course_instance_role: 'Student Data Editor',
          authn_user_id: '1',
        });
      }),
    );
    await insertCoursePermissionsByUserUid({
      course_id: '1',
      uid: mockStaffNoStudentPermission.authUid,
      course_role: 'Editor',
      authn_user_id: '1',
    });
  });

  afterAll(() => setUser(defaultUser));

  describe('Submit and grade a manually graded question', () => {
    describe('Student submission tags question for grading', () => {
      test('load page as student', async () => {
        iqUrl = await loadHomeworkQuestionUrl(mockStudents[0]);
        iqId = parseInstanceQuestionId(iqUrl);
        manualGradingIQUrl = `${manualGradingAssessmentUrl}/instance_question/${iqId}`;

        const instanceQuestion = await sqldb.queryRow(
          sql.get_instance_question,
          { iqId },
          InstanceQuestionSchema,
        );
        assert.equal(instanceQuestion.requires_manual_grading, false);
      });

      test('submit an answer to the question', async () => {
        const gradeRes = await saveOrGrade(iqUrl, {}, 'save', [
          { name: 'fib.py', contents: Buffer.from('solution').toString('base64') },
        ]);
        const questionsPage = await gradeRes.text();
        const $questionsPage = cheerio.load(questionsPage);

        assert.equal(gradeRes.status, 200);
        assert.equal(
          getLatestSubmissionStatus($questionsPage),
          'manual grading: waiting for grading',
        );
      });

      test('should tag question as requiring grading', async () => {
        const instanceQuestion = await sqldb.queryRow(
          sql.get_instance_question,
          { iqId },
          InstanceQuestionSchema,
        );
        assert.equal(instanceQuestion.requires_manual_grading, true);
      });

      test('assessments listing page should show manual grading badge', async () => {
        setUser(defaultUser);
        const res = await fetch(assessmentsUrl);
        assert.equal(res.ok, true);
        const $ = cheerio.load(await res.text());
        const row = $(`tr:contains("${assessmentTitle}")`);
        assert.equal(row.length, 1);
        const badge = row.find('[data-testid="manual-grading-badge"]');
        assert.equal(badge.length, 1);
        assert.include(badge.attr('href'), '/manual_grading');
        assert.equal(badge.attr('aria-label'), '1 submission requires manual grading');
        assert.include(badge.text(), '1');
      });

      test('assessments listing page should not show manual grading badge if user does not have permission', async () => {
        setUser(mockStaffNoStudentPermission);
        const res = await fetch(assessmentsUrl);
        assert.equal(res.ok, true);
        const $ = cheerio.load(await res.text());
        const row = $(`tr:contains("${assessmentTitle}")`);
        assert.equal(row.length, 1);
        const badge = row.find('[data-testid="manual-grading-badge"]');
        assert.equal(badge.length, 0);
      });
    });

    describe('Manual grading behavior while instance is open', () => {
      test('manual grading page should warn about an open instance', async () => {
        setUser(defaultUser);
        const manualGradingPage = await (await fetch(manualGradingAssessmentUrl)).text();
        $manualGradingPage = cheerio.load(manualGradingPage);
        assertAlert($manualGradingPage, 'has one open instance');
      });

      test('manual grading page should list one question requiring grading', () => {
        const row = $manualGradingPage(`tr:contains("${manualGradingQuestionTitle}")`);
        assert.equal(row.length, 1);
        const count = row.find('td[data-testid="iq-to-grade-count"]').text().replaceAll(/\s/g, '');
        assert.equal(count, '1/1');
        const nextButton = row.find('.btn:contains("next submission")');
        assert.equal(nextButton.length, 1);

        // Extract URLs from the HTML to verify they're correct
        const questionLink = row.find('td:first-child a').attr('href');
        assert(questionLink);
        manualGradingAssessmentQuestionUrl = siteUrl + questionLink;
        const nextUngradedLink = nextButton.attr('href');
        assert(nextUngradedLink);
        manualGradingNextUngradedUrl = siteUrl + nextUngradedLink;
      });

      test('manual grading page for assessment question should warn about an open instance', async () => {
        setUser(defaultUser);
        const manualGradingAQPage = await (await fetch(manualGradingAssessmentQuestionUrl)).text();
        const $manualGradingAQPage = cheerio.load(manualGradingAQPage);
        assertAlert($manualGradingAQPage, 'has one open instance');
      });

      test('manual grading page for assessment question should list one instance', async () => {
        setUser(defaultUser);
        const instanceList = await loadInstances(manualGradingAssessmentQuestionUrl);
        assert.lengthOf(instanceList, 1);
        assert.equal(instanceList[0].instance_question.id, iqId);
        assert.isOk(instanceList[0].instance_question.requires_manual_grading);
        assert.isNotOk(instanceList[0].instance_question.assigned_grader);
        assert.isNotOk(instanceList[0].assigned_grader_name);
        assert.isNotOk(instanceList[0].instance_question.last_grader);
        assert.isNotOk(instanceList[0].last_grader_name);
      });

      test('manual grading page for instance question should warn about an open instance', async () => {
        setUser(defaultUser);
        const manualGradingIQPage = await (await fetch(manualGradingIQUrl)).text();
        const $manualGradingIQPage = cheerio.load(manualGradingIQPage);
        assertAlert($manualGradingIQPage, 'is still open');
      });
    });

    describe('Manual grading behaviour when instance is closed', () => {
      test('close assessment', async () => {
        setUser(defaultUser);
        const jobSequenceId = await gradeAllAssessmentInstances({
          assessment_id: assessmentId,
          user_id: '1',
          authn_user_id: '1',
          close: true,
          ignoreGradeRateLimit: true,
          ignoreRealTimeGradingDisabled: true,
        });
        await waitForJobSequence(jobSequenceId);
      });

      test('manual grading page should NOT warn about an open instance', async () => {
        setUser(defaultUser);
        const manualGradingPage = await (await fetch(manualGradingAssessmentUrl)).text();
        $manualGradingPage = cheerio.load(manualGradingPage);
        assertAlert($manualGradingPage, 'has one open instance', 0);
      });

      test('manual grading page for assessment question should NOT warn about an open instance', async () => {
        setUser(defaultUser);
        const manualGradingAQPage = await (await fetch(manualGradingAssessmentQuestionUrl)).text();
        const $manualGradingAQPage = cheerio.load(manualGradingAQPage);
        assertAlert($manualGradingAQPage, 'has one open instance', 0);
      });

      test('manual grading page for instance question should NOT warn about an open instance', async () => {
        setUser(defaultUser);
        const manualGradingIQPage = await (await fetch(manualGradingIQUrl)).text();
        const $manualGradingIQPage = cheerio.load(manualGradingIQPage);
        assertAlert($manualGradingIQPage, 'is still open', 0);
      });

      test('next ungraded button should point to existing instance for all graders', async () => {
        setUser(defaultUser);
        let nextUngraded = await fetch(manualGradingNextUngradedUrl, { redirect: 'manual' });
        assert.equal(nextUngraded.status, 302);
        assert.equal(nextUngraded.headers.get('location'), new URL(manualGradingIQUrl).pathname);
        setUser(mockStaff[0]);
        nextUngraded = await fetch(manualGradingNextUngradedUrl, { redirect: 'manual' });
        assert.equal(nextUngraded.status, 302);
        assert.equal(nextUngraded.headers.get('location'), new URL(manualGradingIQUrl).pathname);
        setUser(mockStaff[1]);
        nextUngraded = await fetch(manualGradingNextUngradedUrl, { redirect: 'manual' });
        assert.equal(nextUngraded.status, 302);
        assert.equal(nextUngraded.headers.get('location'), new URL(manualGradingIQUrl).pathname);
      });
    });

    describe('Assigning grading to staff members', () => {
      test('tag question to specific grader', async () => {
        setUser(defaultUser);
        const client = await createTrpcClient(manualGradingAssessmentQuestionUrl);
        await client.manualGrading.setAssignedGrader.mutate({
          assigned_grader: mockStaff[0].id!,
          instance_question_ids: [iqId.toString()],
        });
      });

      test('manual grading page for assessment question should list tagged grader', async () => {
        setUser(defaultUser);
        const instanceList = await loadInstances(manualGradingAssessmentQuestionUrl);
        assert(instanceList);
        assert.lengthOf(instanceList, 1);
        assert.equal(instanceList[0].instance_question.id, iqId);
        assert.isOk(instanceList[0].instance_question.requires_manual_grading);
        assert.equal(instanceList[0].instance_question.assigned_grader, mockStaff[0].id);
        assert.equal(instanceList[0].assigned_grader_name, mockStaff[0].authName);
        assert.isNotOk(instanceList[0].instance_question.last_grader);
        assert.isNotOk(instanceList[0].last_grader_name);
      });

      test('manual grading page should show next ungraded button for assigned grader', async () => {
        setUser(mockStaff[0]);
        const manualGradingPage = await (await fetch(manualGradingAssessmentUrl)).text();
        $manualGradingPage = cheerio.load(manualGradingPage);
        const row = $manualGradingPage(`tr:contains("${manualGradingQuestionTitle}")`);
        assert.equal(row.length, 1);
        const count = row.find('td[data-testid="iq-to-grade-count"]').text().replaceAll(/\s/g, '');
        assert.equal(count, '1/1');
        const nextButton = row.find('.btn:contains("next submission")');
        assert.equal(nextButton.length, 1);
      });

      test('manual grading page should NOT show next ungraded button for non-assigned grader', async () => {
        setUser(mockStaff[1]);
        const manualGradingPage = await (await fetch(manualGradingAssessmentUrl)).text();
        $manualGradingPage = cheerio.load(manualGradingPage);
        const row = $manualGradingPage(`tr:contains("${manualGradingQuestionTitle}")`);
        assert.equal(row.length, 1);
        const count = row.find('td[data-testid="iq-to-grade-count"]').text().replaceAll(/\s/g, '');
        assert.equal(count, '1/1');
        const nextButton = row.find('.btn:contains("next submission")');
        assert.equal(nextButton.length, 0);
      });

      test('next ungraded button should point to existing instance for assigned grader', async () => {
        setUser(mockStaff[0]);
        const nextUngraded = await fetch(manualGradingNextUngradedUrl, { redirect: 'manual' });
        assert.equal(nextUngraded.status, 302);
        assert.equal(nextUngraded.headers.get('location'), new URL(manualGradingIQUrl).pathname);
      });

      test('next ungraded button should point to general page for non-assigned graders', async () => {
        setUser(mockStaff[1]);
        const nextUngraded = await fetch(manualGradingNextUngradedUrl, { redirect: 'manual' });
        assert.equal(nextUngraded.status, 302);
        assert.equal(
          nextUngraded.headers.get('location'),
          new URL(manualGradingAssessmentQuestionUrl).pathname,
        );
      });
    });

    describe('Submit a grade using percentage (whole)', () => {
      test('submit a grade using percentage', async () => {
        setUser(mockStaff[2]);
        score_percent = 30;
        score_points = (score_percent * 6) / 100;
        feedback_note = 'Test feedback note';
        await submitGradeForm('percentage');
      });

      checkGradingResults(mockStaff[0], mockStaff[2]);
    });

    describe('Submit a grade using percentage (float)', () => {
      test('submit a grade using percentage', async () => {
        setUser(mockStaff[2]);
        score_percent = 20.5;
        score_points = (score_percent * 6) / 100;
        feedback_note = 'Test feedback note';
        await submitGradeForm('percentage');
      });

      checkGradingResults(mockStaff[0], mockStaff[2]);
    });

    describe('Submit a grade using points (whole)', () => {
      test('submit a grade using points', async () => {
        setUser(mockStaff[1]);
        score_points = 4;
        score_percent = Math.round((score_points / 6) * 10000) / 100;
        feedback_note = 'Test feedback note updated';
        await submitGradeForm('points');
      });

      checkGradingResults(mockStaff[0], mockStaff[1]);
    });

    describe('Submit a grade using points (float)', () => {
      test('submit a grade using points', async () => {
        setUser(mockStaff[1]);
        score_points = 4.25;
        score_percent = Math.round((score_points / 6) * 10000) / 100;
        feedback_note = 'Test feedback note updated';
        await submitGradeForm('points');
      });

      checkGradingResults(mockStaff[0], mockStaff[1]);
    });

    describe('Using rubric', () => {
      describe('Positive grading', () => {
        test('set rubric settings for positive grading should succeed', async () => {
          setUser(mockStaff[0]);
          const manualGradingIQPage = await (await fetch(manualGradingIQUrl)).text();
          rubric_items = [
            { points: 6, description: 'First rubric item', always_show_to_students: true },
            {
              points: 3,
              description: 'Second rubric item (partial, with `markdown`)',
              explanation: 'Explanation with **markdown**',
              grader_note: 'Instructions with *markdown*',
              description_render: 'Second rubric item (partial, with <code>markdown</code>)',
              explanation_render: '<p>Explanation with <strong>markdown</strong></p>',
              grader_note_render: '<p>Instructions with <em>markdown</em></p>',
              always_show_to_students: false,
            },
            {
              points: 0.4,
              description: 'Third rubric item (partial, with moustache: {{params.value1}})',
              explanation: 'Explanation with moustache: {{params.value2}}',
              grader_note:
                'Instructions with *markdown* and moustache: {{params.value3}}\n\nAnd more than one line',
              description_render: 'Third rubric item (partial, with moustache: 37)',
              explanation_render: '<p>Explanation with moustache: 43</p>',
              grader_note_render:
                '<p>Instructions with <em>markdown</em> and moustache: 49</p>\n<p>And more than one line</p>',
              always_show_to_students: true,
            },
            {
              points: -1.6,
              description: 'Penalty rubric item (negative points, floating point)',
              always_show_to_students: false,
            },
            {
              points: 0,
              description: 'Rubric item with no value (zero points)',
              always_show_to_students: true,
            },
          ];

          const response = await fetch(manualGradingIQUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify(
              buildRubricSettingsPayload({
                manualGradingIQPage,
                replace_auto_points: false,
                starting_points: 0,
                min_points: -0.3,
                max_extra_points: 0.3,
                rubric_items,
              }),
            ),
          });

          assert.equal(response.ok, true);
        });

        checkSettingsResults(0, -0.3, 0.3, '');

        test('submit a grade using a positive rubric', async () => {
          setUser(mockStaff[0]);
          selected_rubric_items = [0, 2, 3];
          score_points = 4.8;
          score_percent = 80;
          feedback_note = 'Test feedback note updated after rubric';
          await submitGradeForm();
        });

        checkGradingResults(mockStaff[0], mockStaff[0]);
      });

      describe('Changing rubric item points', () => {
        test('update rubric items should succeed', async () => {
          setUser(mockStaff[0]);
          const manualGradingIQPage = await (await fetch(manualGradingIQUrl)).text();
          assert.isDefined(rubric_items);
          rubric_items[2].points = 1;
          score_points = 5.4;
          score_percent = 90;

          const response = await fetch(manualGradingIQUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify(
              buildRubricSettingsPayload({
                manualGradingIQPage,
                replace_auto_points: false,
                starting_points: 0,
                min_points: -0.5,
                max_extra_points: 0.5,
                rubric_items,
              }),
            ),
          });

          assert.equal(response.ok, true);
        });

        checkSettingsResults(0, -0.5, 0.5, '');
        checkGradingResults(mockStaff[0], mockStaff[0]);
      });

      describe('Changing rubric grader guidelines', () => {
        const grader_guidelines =
          'Accept answers with an absolute error of at most `0.01`.\n\nBe lenient when grading arithmetic mistakes.';
        test('update rubric grader guidelines should succeed', async () => {
          setUser(mockStaff[0]);
          const manualGradingIQPage = await (await fetch(manualGradingIQUrl)).text();

          assert.isDefined(rubric_items);

          const response = await fetch(manualGradingIQUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify(
              buildRubricSettingsPayload({
                manualGradingIQPage,
                replace_auto_points: false,
                starting_points: 0,
                min_points: -0.5,
                max_extra_points: 0.5,
                rubric_items,
                grader_guidelines,
              }),
            ),
          });

          assert.equal(response.ok, true);
        });

        checkSettingsResults(0, -0.5, 0.5, grader_guidelines);

        test('grader guidelines should render Markdown formatting', async () => {
          const manualGradingIQPage = await (await fetch(manualGradingIQUrl)).text();
          const $manualGradingIQPage = cheerio.load(manualGradingIQPage);
          const graderGuidelines = $manualGradingIQPage('[data-testid="grader-guidelines"]');

          assert.equal(graderGuidelines.children('p').length, 2);
          assert.equal(graderGuidelines.find('code').text(), '0.01');
        });
      });

      describe('Grading without rubric items', () => {
        test('submit a grade using a positive rubric', async () => {
          setUser(mockStaff[0]);
          selected_rubric_items = [];
          score_points = 0;
          score_percent = 0;
          feedback_note = 'Test feedback note without any rubric items';
          await submitGradeForm();
        });

        checkGradingResults(mockStaff[0], mockStaff[0]);

        test('update rubric items should succeed', async () => {
          setUser(mockStaff[0]);
          const manualGradingIQPage = await (await fetch(manualGradingIQUrl)).text();
          assert.isDefined(rubric_items);

          const response = await fetch(manualGradingIQUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify(
              buildRubricSettingsPayload({
                manualGradingIQPage,
                replace_auto_points: false,
                starting_points: 0,
                min_points: -0.3,
                max_extra_points: 0.3,
                rubric_items,
              }),
            ),
          });

          assert.equal(response.ok, true);
        });

        checkSettingsResults(0, -0.3, 0.3, '');
        checkGradingResults(mockStaff[0], mockStaff[0]);
      });

      describe('Using adjust points', () => {
        test('submit a grade using a rubric with adjust points', async () => {
          setUser(mockStaff[3]);
          selected_rubric_items = [1, 3];
          adjust_points = -0.2;
          score_points = 1.2;
          score_percent = 20;
          feedback_note = 'Test feedback note updated after rubric and adjustment';
          await submitGradeForm();
        });

        checkGradingResults(mockStaff[0], mockStaff[3]);
      });

      describe('Floor and ceiling (max/min points)', () => {
        test('submit a grade that reaches the ceiling', async () => {
          setUser(mockStaff[3]);
          selected_rubric_items = [0, 1];
          adjust_points = null;
          score_points = 6.3;
          score_percent = 105;
          feedback_note = 'Test feedback note updated over ceiling';
          await submitGradeForm();
        });

        checkGradingResults(mockStaff[0], mockStaff[3]);

        test('submit a grade that reaches the ceiling with adjust points', async () => {
          setUser(mockStaff[3]);
          selected_rubric_items = [0, 1];
          adjust_points = 1.2;
          score_points = 7.5;
          score_percent = 125;
          feedback_note = 'Test feedback note updated over ceiling and adjustment';
          await submitGradeForm();
        });

        checkGradingResults(mockStaff[0], mockStaff[3]);

        test('update rubric items should succeed', async () => {
          setUser(mockStaff[0]);
          const manualGradingIQPage = await (await fetch(manualGradingIQUrl)).text();
          assert.isDefined(rubric_items);
          score_points = 6.9;
          score_percent = 115;

          const response = await fetch(manualGradingIQUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify(
              buildRubricSettingsPayload({
                manualGradingIQPage,
                replace_auto_points: false,
                starting_points: 0,
                min_points: -0.3,
                max_extra_points: -0.3,
                rubric_items,
              }),
            ),
          });

          assert.equal(response.ok, true);
        });

        checkSettingsResults(0, -0.3, -0.3, '');
        checkGradingResults(mockStaff[0], mockStaff[0]);

        test('submit a grade that reaches the floor', async () => {
          setUser(mockStaff[3]);
          selected_rubric_items = [2, 3];
          adjust_points = null;
          score_points = -0.3;
          score_percent = -5;
          feedback_note = 'Test feedback note updated over ceiling';
          await submitGradeForm();
        });

        checkGradingResults(mockStaff[0], mockStaff[3]);
      });

      describe('Negative grading', () => {
        test('set rubric settings to negative grading should succeed', async () => {
          setUser(mockStaff[0]);
          const manualGradingIQPage = await (await fetch(manualGradingIQUrl)).text();
          rubric_items = [
            { points: 0, description: 'First rubric item', always_show_to_students: true },
            {
              points: -3,
              description: 'Second rubric item (partial, with `markdown`)',
              explanation: 'Explanation with **markdown**',
              grader_note: 'Instructions with *markdown*',
              description_render: 'Second rubric item (partial, with <code>markdown</code>)',
              explanation_render: '<p>Explanation with <strong>markdown</strong></p>',
              grader_note_render: '<p>Instructions with <em>markdown</em></p>',
              always_show_to_students: true,
            },
            {
              points: -4,
              description: 'Third rubric item (partial, with moustache: {{params.value1}})',
              explanation: 'Explanation with moustache: {{params.value2}}',
              grader_note:
                'Instructions with *markdown* and moustache: {{params.value3}}\n\nAnd more than one line',
              description_render: 'Third rubric item (partial, with moustache: 37)',
              explanation_render: '<p>Explanation with moustache: 43</p>',
              grader_note_render:
                '<p>Instructions with <em>markdown</em> and moustache: 49</p>\n<p>And more than one line</p>',
              always_show_to_students: false,
            },
            {
              points: 1.6,
              description:
                'Positive rubric item in negative grading (positive points, floating point)',
              always_show_to_students: false,
            },
            {
              points: 6,
              description: 'Rubric item with positive reaching maximum',
              always_show_to_students: true,
            },
          ];

          const response = await fetch(manualGradingIQUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify(
              buildRubricSettingsPayload({
                manualGradingIQPage,
                replace_auto_points: false,
                starting_points: 6,
                min_points: -0.6,
                max_extra_points: 0.6,
                rubric_items,
              }),
            ),
          });

          assert.equal(response.ok, true);
        });

        checkSettingsResults(6, -0.6, 0.6, '');

        test('submit a grade using a negative rubric', async () => {
          setUser(mockStaff[0]);
          selected_rubric_items = [0, 2, 3];
          adjust_points = null;
          score_points = 3.6;
          score_percent = 60;
          feedback_note = 'Test feedback note updated after negative rubric';
          await submitGradeForm();
        });

        checkGradingResults(mockStaff[0], mockStaff[0]);
      });

      describe('Nested rubric groups', () => {
        let manualPointsBefore: number | null;

        async function saveRubricItems(items: RubricItem[]) {
          setUser(mockStaff[0]);
          const manualGradingIQPage = await (await fetch(manualGradingIQUrl)).text();
          return await fetch(manualGradingIQUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify(
              buildRubricSettingsPayload({
                manualGradingIQPage,
                replace_auto_points: false,
                starting_points: 6,
                min_points: -0.6,
                max_extra_points: 0.6,
                rubric_items: items,
              }),
            ),
          });
        }

        async function selectRubricRows() {
          const rows = await sqldb.queryRows(sql.select_rubric_items, { iqId }, RubricItemSchema);
          return rows.map((row) => ({
            id: row.id,
            description: row.description,
            number: row.number,
            is_group: row.is_group,
            parent: rows.find((other) => other.id === row.parent_id)?.description ?? null,
            key_binding: row.key_binding,
            selection_rule: row.selection_rule,
          }));
        }

        async function selectManualPoints() {
          const iq = await sqldb.queryRow(
            sql.get_instance_question,
            { iqId },
            InstanceQuestionSchema,
          );
          return iq.manual_points;
        }

        const group = (description: string, extra: Partial<RubricItem> = {}): RubricItem => ({
          points: 0,
          description,
          always_show_to_students: true,
          is_group: true,
          ...extra,
        });

        test('save the existing items nested into groups', async () => {
          assert.isDefined(rubric_items);
          manualPointsBefore = await selectManualPoints();
          const [first, second, third, fourth, fifth] = rubric_items;
          // Keeping the existing items (and their IDs) means the current
          // grading's applied items survive the re-score.
          const response = await saveRubricItems([
            first,
            group('Select one', { selection_rule: 'up_to_one' }),
            { ...second, depth: 1 },
            { ...third, depth: 1 },
            group('Outer'),
            group('Inner', { depth: 1 }),
            { ...fourth, depth: 2 },
            { ...fifth, depth: 1 },
          ]);
          assert.isTrue(response.ok);
        });

        test('rows are stored in depth-first order with parents and leaf key bindings', async () => {
          assert.isDefined(rubric_items);
          const [first, second, third, fourth, fifth] = rubric_items;
          const leaf = (item: RubricItem, parent: string | null, key_binding: string) => ({
            description: item.description,
            is_group: false,
            parent,
            key_binding,
            selection_rule: null,
          });
          const groupRow = (
            description: string,
            parent: string | null,
            selection_rule: RubricItem['selection_rule'] | null = null,
          ) => ({ description, is_group: true, parent, key_binding: null, selection_rule });

          const rows = await selectRubricRows();
          assert.deepEqual(
            rows.map(({ id: _id, ...row }) => row),
            [
              leaf(first, null, '1'),
              groupRow('Select one', null, 'up_to_one'),
              leaf(second, 'Select one', '2'),
              leaf(third, 'Select one', '3'),
              groupRow('Outer', null),
              groupRow('Inner', 'Outer'),
              leaf(fourth, 'Inner', '4'),
              leaf(fifth, 'Outer', '5'),
            ].map((row, number) => ({ ...row, number })),
          );
          assert.deepEqual(
            rows.filter((row) => !row.is_group).map((row) => row.id),
            rubric_items.map((item) => item.id),
          );
        });

        test('nesting does not change the existing grade', async () => {
          assert.equal(await selectManualPoints(), manualPointsBefore);
        });

        test('students see groups as headings around their items', async () => {
          assert.isDefined(rubric_items);
          const [first, second, third, fourth, fifth] = rubric_items;
          // Same nesting as above, plus a group whose only item is neither
          // always shown nor selected, so students shouldn't see it.
          const response = await saveRubricItems([
            first,
            group('Select one', { selection_rule: 'up_to_one' }),
            { ...second, depth: 1 },
            { ...third, depth: 1 },
            group('Outer'),
            group('Inner', { depth: 1 }),
            { ...fourth, depth: 2 },
            { ...fifth, depth: 1 },
            group('Hidden group'),
            {
              points: -1,
              description: 'Hidden item',
              always_show_to_students: false,
              depth: 1,
            },
          ]);
          assert.isTrue(response.ok);

          const rows = await selectRubricRows();
          const idOf = (description: string) => {
            const row = rows.find((candidate) => candidate.description === description);
            assert.isDefined(row);
            return row.id;
          };

          setUser(mockStudents[0]);
          const $page = cheerio.load(await (await fetch(iqUrl)).text());
          const feedback = $page('[data-testid="submission-with-feedback"]').first();
          const groupBlock = (description: string) =>
            feedback.find(`[data-testid="rubric-group-${idOf(description)}"]`);
          const itemsIn = (description: string) =>
            groupBlock(description)
              .find('[data-testid^="rubric-item-container-"]')
              .map((_, el) => $page(el).attr('data-testid'))
              .get();
          const container = (item: RubricItem) => `rubric-item-container-${idOf(item.description)}`;

          assert.sameMembers(itemsIn('Select one'), [container(second), container(third)]);
          assert.sameMembers(itemsIn('Outer'), [container(fourth), container(fifth)]);
          assert.sameMembers(itemsIn('Inner'), [container(fourth)]);
          assert.equal(groupBlock('Hidden group').length, 0);
          assert.equal(feedback.find(`[data-testid="${container(first)}"]`).length, 1);
          assert.equal(
            groupBlock('Select one')
              .find('[data-testid="rubric-group-points"]')
              .first()
              .text()
              .trim(),
            '[-4]',
          );
          assert.equal(
            groupBlock('Outer').find('[data-testid="rubric-group-points"]').first().text().trim(),
            '[+1.6]',
          );

          const listLabel = (list: cheerio.Cheerio<AnyNode>) =>
            $page(`#${list.attr('aria-labelledby')}`)
              .text()
              .trim();
          for (const description of ['Select one', 'Outer', 'Inner']) {
            assert.equal(listLabel(groupBlock(description).find('ul').first()), description);
          }
          assert.equal(listLabel(groupBlock('Inner').closest('ul[aria-labelledby]')), 'Outer');
        });

        test('a group cannot be applied as a grading item', async () => {
          const rows = await sqldb.queryRows(sql.select_rubric_items, { iqId }, RubricItemSchema);
          const groupRow = rows.find((row) => row.is_group);
          assert.isDefined(groupRow);
          await expect(
            insertRubricGrading(groupRow.rubric_id, 6, 6, [{ rubric_item_id: groupRow.id }], null),
          ).rejects.toThrow(/Rubric groups cannot be selected/);
        });

        test('rejects a grade with two items selected in a select-one group', async () => {
          setUser(mockStaff[0]);
          const selectedBefore = selected_rubric_items;
          selected_rubric_items = [1, 2];
          const response = await submitGradeForm();
          selected_rubric_items = selectedBefore;
          assert.equal(response.status, 400);
          assert.equal(await selectManualPoints(), manualPointsBefore);
        });

        test('rejects a grade that selects a group', async () => {
          const groupRow = (await selectRubricRows()).find((row) => row.description === 'Outer');
          assert.isDefined(groupRow);
          const response = await submitGradeForm('rubric', [groupRow.id]);
          assert.equal(response.status, 400);
          assert.equal(await selectManualPoints(), manualPointsBefore);
        });

        test('the grading panel offers only leaf items as choices', async () => {
          const rows = await selectRubricRows();
          const $page = cheerio.load(await (await fetch(manualGradingIQUrl)).text());
          const choices = $page('form[name=manual-grading-form] .js-selectable-rubric-item')
            .map((_, el) => $page(el).attr('value'))
            .get();
          assert.sameMembers(
            choices,
            rows.filter((row) => !row.is_group).map((row) => row.id),
          );
        });

        test('student feedback does not show groups as rubric items', async () => {
          const rows = await selectRubricRows();
          iqUrl = await loadHomeworkQuestionUrl(mockStudents[0]);
          const $page = cheerio.load(await (await fetch(iqUrl)).text());
          setUser(mockStaff[0]);
          const shownIds = $page('[data-testid="submission-with-feedback"]')
            .first()
            .find('[data-testid^="rubric-item-container-"]')
            .map((_, el) => $page(el).attr('data-testid')?.replace('rubric-item-container-', ''))
            .get();
          assert.isNotEmpty(shownIds);
          const groupIds = new Set(rows.filter((row) => row.is_group).map((row) => row.id));
          assert.isEmpty(shownIds.filter((id) => groupIds.has(id)));
        });

        test.each([
          {
            case: 'an item indented under another item',
            items: [
              { points: 1, description: 'Leaf', always_show_to_students: true },
              { points: 1, description: 'Child of leaf', always_show_to_students: true, depth: 1 },
            ],
          },
          {
            case: 'a group with points',
            items: [
              group('Group', { points: 2 }),
              { points: 1, description: 'Leaf', always_show_to_students: true, depth: 1 },
            ],
          },
          {
            case: 'a selection rule on a group that contains groups',
            items: [
              group('Outer', { selection_rule: 'up_to_one' }),
              group('Inner', { depth: 1 }),
              { points: 1, description: 'Leaf', always_show_to_students: true, depth: 2 },
            ],
          },
          {
            case: 'more than three levels of nesting',
            items: [
              group('Level 1'),
              group('Level 2', { depth: 1 }),
              group('Level 3', { depth: 2 }),
              { points: 1, description: 'Leaf', always_show_to_students: true, depth: 3 },
            ],
          },
          {
            case: 'a rubric with only groups',
            items: [group('Empty group')],
          },
        ])('rejects $case', async ({ items }) => {
          const rowsBefore = await selectRubricRows();
          const response = await saveRubricItems(items);
          assert.isFalse(response.ok);
          assert.deepEqual(await selectRubricRows(), rowsBefore);
        });

        test.each([
          { case: 'with the same ID', id: (id: string) => id },
          { case: 'with a zero-padded ID', id: (id: string) => `0${id}` },
        ])('rejects a rubric item that appears twice $case', async ({ id }) => {
          assert.isDefined(rubric_items);
          const [first] = rubric_items;
          assert.isDefined(first.id);
          const rowsBefore = await selectRubricRows();
          const response = await saveRubricItems([...rubric_items, { ...first, id: id(first.id) }]);
          assert.isFalse(response.ok);
          assert.deepEqual(await selectRubricRows(), rowsBefore);
        });

        test('flattening the rubric again removes the groups', async () => {
          assert.isDefined(rubric_items);
          const response = await saveRubricItems(rubric_items);
          assert.isTrue(response.ok);

          const rows = await selectRubricRows();
          assert.deepEqual(
            rows.map((row) => [row.id, row.number, row.parent, row.key_binding]),
            rubric_items.map((item, number) => [item.id, number, null, `${number + 1}`]),
          );
          assert.equal(await selectManualPoints(), manualPointsBefore);
        });

        test('the assessment question page validates rubric items', async () => {
          assert.isDefined(rubric_items);
          setUser(mockStaff[0]);
          const manualGradingAQPage = await (
            await fetch(manualGradingAssessmentQuestionUrl)
          ).text();
          const payload = buildRubricSettingsPayload({
            manualGradingIQPage: manualGradingAQPage,
            replace_auto_points: false,
            starting_points: 6,
            min_points: -0.6,
            max_extra_points: 0.6,
            rubric_items,
          });
          const rowsBefore = await selectRubricRows();
          const response = await fetch(manualGradingAssessmentQuestionUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify({
              ...payload,
              rubric_items: payload.rubric_items.map((item) => ({ ...item, depth: -1 })),
            }),
          });
          assert.equal(response.status, 400);
          assert.deepEqual(await selectRubricRows(), rowsBefore);

          const validResponse = await fetch(manualGradingAssessmentQuestionUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify(payload),
          });
          assert.equal(validResponse.status, 200);
          assert.deepEqual(await selectRubricRows(), rowsBefore);
        });

        checkSettingsResults(6, -0.6, 0.6, '');
      });
    });

    describe('New submission after manual grading', () => {
      test('re-open assessment', async () => {
        setUser(defaultUser);
        await updateAssessmentInstancesTimeLimit({
          assessment_id: assessmentId,
          assessment_instance_ids: null,
          base_time: 'null',
          time_add: 0,
          exact_date: new Date(),
          reopen_closed: true,
          authn_user_id: '1',
        });
      });

      test('load page as student', async () => {
        iqUrl = await loadHomeworkQuestionUrl(mockStudents[0]);
        iqId = parseInstanceQuestionId(iqUrl);
        manualGradingIQUrl = `${manualGradingAssessmentUrl}/instance_question/${iqId}`;

        const instanceQuestion = await sqldb.queryRow(
          sql.get_instance_question,
          { iqId },
          InstanceQuestionSchema,
        );
        assert.equal(instanceQuestion.requires_manual_grading, false);
      });

      test('submit an answer to the question', async () => {
        const gradeRes = await saveOrGrade(iqUrl, {}, 'save', [
          { name: 'fib.py', contents: Buffer.from('solution').toString('base64') },
        ]);
        const questionsPage = await gradeRes.text();
        const $questionsPage = cheerio.load(questionsPage);

        assert.equal(gradeRes.status, 200);
        assert.equal(
          getLatestSubmissionStatus($questionsPage),
          'manual grading: waiting for grading',
        );
      });

      test('should tag question as requiring grading', async () => {
        const instanceQuestion = await sqldb.queryRow(
          sql.get_instance_question,
          { iqId },
          InstanceQuestionSchema,
        );
        assert.equal(instanceQuestion.requires_manual_grading, true);
      });

      test('student view should keep the old feedback/rubric', async () => {
        iqUrl = await loadHomeworkQuestionUrl(mockStudents[0]);
        const questionsPage = await (await fetch(iqUrl)).text();
        const $questionsPage = cheerio.load(questionsPage);
        const submissions = $questionsPage('[data-testid="submission-with-feedback"]');
        assert.equal(submissions.eq(0).find('[id^="submission-feedback-"]').length, 0);
        assert.equal(submissions.eq(1).find('[id^="submission-feedback-"]').length, 1);
        assert.equal(
          submissions.eq(1).find('[data-testid="feedback-body"]').first().text().trim(),
          feedback_note,
        );
      });

      test('manual grading page should warn about an open instance', async () => {
        setUser(defaultUser);
        const manualGradingPage = await (await fetch(manualGradingAssessmentUrl)).text();
        $manualGradingPage = cheerio.load(manualGradingPage);
        assertAlert($manualGradingPage, 'has one open instance');
      });

      test('manual grading page should list one question requiring grading', () => {
        const row = $manualGradingPage(`tr:contains("${manualGradingQuestionTitle}")`);
        assert.equal(row.length, 1);
        const count = row.find('td[data-testid="iq-to-grade-count"]').text().replaceAll(/\s/g, '');
        assert.equal(count, '1/1');

        // Extract URLs from the HTML to verify they're correct
        const questionLink = row.find('td:first-child a').attr('href');
        assert(questionLink);
        manualGradingAssessmentQuestionUrl = siteUrl + questionLink;

        // The "next submission" button only shows if the current user has questions assigned to them
        // or if there are unassigned questions. The current user, "defaultUser",
        // does not have any questions assigned to them,
        // because it was assigned to "mockStaff[0]" in the previous test.
        const nextButton = row.find('.btn:contains("next submission")');
        assert.equal(nextButton.length, 0);
        manualGradingNextUngradedUrl = manualGradingAssessmentQuestionUrl + '/next_ungraded';
      });

      test('manual grading page for assessment question should warn about an open instance', async () => {
        setUser(defaultUser);
        const manualGradingAQPage = await (await fetch(manualGradingAssessmentQuestionUrl)).text();
        const $manualGradingAQPage = cheerio.load(manualGradingAQPage);
        assertAlert($manualGradingAQPage, 'has one open instance');
      });

      test('manual grading page for assessment question should list one instance', async () => {
        setUser(defaultUser);
        const instanceList = await loadInstances(manualGradingAssessmentQuestionUrl);
        assert.lengthOf(instanceList, 1);
        assert.equal(instanceList[0].instance_question.id, iqId);
        assert.isOk(instanceList[0].instance_question.requires_manual_grading);
      });

      test('manual grading page for instance question should warn about an open instance', async () => {
        setUser(defaultUser);
        const manualGradingIQPage = await (await fetch(manualGradingIQUrl)).text();
        const $manualGradingIQPage = cheerio.load(manualGradingIQPage);
        assertAlert($manualGradingIQPage, 'is still open');
      });

      test('submit a new grade', async () => {
        setUser(mockStaff[1]);
        selected_rubric_items = [1, 2, 4];
        adjust_points = null;
        score_points = 5;
        score_percent = 83.33;
        feedback_note = 'Test feedback note for second submission';
        await submitGradeForm();
      });

      checkGradingResults(mockStaff[0], mockStaff[1]);
    });
  });
});
