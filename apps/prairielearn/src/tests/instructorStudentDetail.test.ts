import { afterAll, assert, beforeAll, describe, test } from 'vitest';

import { makeAssessmentInstance, setAssessmentInstanceScore } from '../lib/assessment.js';
import { dangerousFullSystemAuthz } from '../lib/authz-data-lib.js';
import { getAssessmentInstanceUrl, getStudentEnrollmentUrl } from '../lib/client/url.js';
import { config } from '../lib/config.js';
import type { Assessment, CourseInstance } from '../lib/db-types.js';
import { selectAssessmentByTid } from '../models/assessment.js';
import { selectCourseInstanceById } from '../models/course-instances.js';
import {
  ensureUncheckedEnrollment,
  inviteStudentByUid,
  setEnrollmentStatus,
} from '../models/enrollment.js';

import { fetchCheerio, getCSRFToken } from './helperClient.js';
import * as helperServer from './helperServer.js';
import { getOrCreateUser } from './utils/auth.js';

const authzData = dangerousFullSystemAuthz();
const gradebookTable = 'table[aria-label="Student Assessment Performance"]';

describe('Instructor student detail', () => {
  let courseInstance: CourseInstance;
  let assessment: Assessment;

  beforeAll(helperServer.before());
  afterAll(helperServer.after);

  beforeAll(async () => {
    courseInstance = await selectCourseInstanceById('1');
    assessment = await selectAssessmentByTid({
      course_instance_id: courseInstance.id,
      tid: 'hw20-afterCompleteVisibility',
    });
  });

  function profileUrl(enrollmentId: string) {
    return `http://localhost:${config.serverPort}${getStudentEnrollmentUrl(courseInstance.id, enrollmentId)}`;
  }

  async function createGradedAssessment(userId: string) {
    const assessmentInstanceId = await makeAssessmentInstance({
      assessment,
      user_id: userId,
      authn_user_id: userId,
      mode: 'Public',
      time_limit_min: null,
      date: new Date(),
      client_fingerprint_id: null,
    });
    await setAssessmentInstanceScore(assessmentInstanceId, 50, userId);
    return getAssessmentInstanceUrl({ courseInstanceId: courseInstance.id, assessmentInstanceId });
  }

  test('shows the former student and their grades while a re-invitation is pending', async () => {
    const name = 'Returning Student';
    const user = await getOrCreateUser({
      uid: 'returning-student@example.com',
      name,
      uin: 'returning-student-uin',
    });
    const enrollment = await ensureUncheckedEnrollment({
      userId: user.id,
      courseInstance,
      authzData,
      requiredRole: ['System'],
      actionDetail: 'implicit_joined',
    });
    assert.isNotNull(enrollment);

    const assessmentUrl = await createGradedAssessment(user.id);
    await setEnrollmentStatus({
      enrollment,
      status: 'left',
      authzData,
      requiredRole: ['System'],
    });

    const url = profileUrl(enrollment.id);
    const beforeInvite = await fetchCheerio(url);
    assert.equal(beforeInvite.status, 200);

    const { $, status } = await fetchCheerio(url, {
      method: 'POST',
      body: new URLSearchParams({
        __action: 'invite_student',
        __csrf_token: getCSRFToken(beforeInvite.$),
      }),
    });
    assert.equal(status, 200);
    assert.include($('h2:has(.badge)').text(), name);
    assert.equal($('h2 .badge').text(), 'Invited');
    assert.include($('.card-body').text(), 'Role: Student');
    const gradeRow = $(`${gradebookTable} tr:has(a[href="${assessmentUrl}"])`);
    assert.equal(gradeRow.find('[data-testid="scorebar"]').text(), '50%');
    assert.lengthOf($('button:contains("View as student")'), 0);
    assert.lengthOf($('button:contains("View gradebook as student")'), 0);
  });

  test('keeps a first-time invite private when the pending UID matches an existing account', async () => {
    const name = 'First-Time Invitee';
    const user = await getOrCreateUser({
      uid: 'first-time-invitee@example.com',
      name,
      uin: 'first-time-invitee-uin',
    });
    // An assessment record alone does not establish an enrollment identity.
    await createGradedAssessment(user.id);
    const enrollment = await inviteStudentByUid({
      uid: user.uid,
      courseInstance,
      authzData,
      requiredRole: ['System'],
    });

    const profile = await fetchCheerio(profileUrl(enrollment.id));
    assert.equal(profile.status, 200);
    assert.include(profile.$('h2:has(.badge)').text(), user.uid);
    assert.notInclude(await profile.text(), name);
    assert.lengthOf(profile.$(gradebookTable), 0);
    assert.include(profile.$('.card-body').text(), 'No gradebook entries found.');
  });
});
