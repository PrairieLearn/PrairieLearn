import { afterAll, assert, beforeAll, describe, test, vi } from 'vitest';
import { z } from 'zod';

import { generatePrefixCsrfToken } from '@prairielearn/signed-token';

import { makeAssessmentInstance, setAssessmentInstanceScore } from '../lib/assessment.js';
import { dangerousFullSystemAuthz } from '../lib/authz-data-lib.js';
import { getStudentEnrollmentUrl } from '../lib/client/url.js';
import { config } from '../lib/config.js';
import type { CourseInstance, StudentLabel } from '../lib/db-types.js';
import { selectAssessmentByTid } from '../models/assessment.js';
import { selectCourseInstanceById } from '../models/course-instances.js';
import {
  ensureUncheckedEnrollment,
  inviteStudentByUid,
  selectOptionalEnrollmentByUid,
  setEnrollmentStatus,
} from '../models/enrollment.js';
import * as studentLabels from '../models/student-label.js';

import { fetchCheerio } from './helperClient.js';
import * as helperServer from './helperServer.js';
import { getOrCreateUser } from './utils/auth.js';

const studentsPath = '/pl/course_instance/1/instructor/instance_admin/students';
const authzData = dangerousFullSystemAuthz();

describe('Instructor student invitations', { concurrent: false }, () => {
  let courseInstance: CourseInstance;
  let labels: StudentLabel[];

  beforeAll(helperServer.before());
  afterAll(helperServer.after);

  beforeAll(async () => {
    courseInstance = await selectCourseInstanceById('1');
    const availableLabels = await studentLabels.selectStudentLabelsInCourseInstance(courseInstance);
    labels = ['Section A', 'Extra time'].map((name) => {
      const label = availableLabels.find((label) => label.name === name);
      assert.isDefined(label);
      return label;
    });
  });

  async function invite(uids: string[], labelIds?: string[]) {
    return await fetch(`http://localhost:${config.serverPort}${studentsPath}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        __action: 'invite_uids',
        __csrf_token: generatePrefixCsrfToken(
          { url: studentsPath, authn_user_id: '1' },
          config.secretKey,
        ),
        uids: uids.join(','),
        labelIds,
      }),
    });
  }

  async function finishInvitation(response: Response) {
    assert.equal(response.status, 200);
    const { job_sequence_id } = z
      .object({ job_sequence_id: z.string() })
      .parse(await response.json());
    await helperServer.waitForJobSequenceSuccess(job_sequence_id);
  }

  async function findEnrollment(uid: string) {
    return await selectOptionalEnrollmentByUid({
      uid,
      courseInstance,
      authzData,
      requiredRole: ['System'],
    });
  }

  test('shows a student’s grades on their profile while re-invited', async () => {
    const name = 'Returning Student';
    const { id: userId, uid } = await getOrCreateUser({
      uid: 'returning-student@example.com',
      name,
      uin: null,
    });
    const enrollmentOptions = { courseInstance, authzData, requiredRole: ['System' as const] };
    const invitation = await inviteStudentByUid({ ...enrollmentOptions, uid });
    const url = `http://localhost:${config.serverPort}${getStudentEnrollmentUrl(courseInstance.id, invitation.id)}`;
    const firstInvitation = await fetchCheerio(url);
    assert.isTrue(firstInvitation.ok);
    assert.notInclude(await firstInvitation.text(), name);

    const enrollment = await ensureUncheckedEnrollment({
      ...enrollmentOptions,
      userId,
      actionDetail: 'implicit_joined',
    });
    assert.isNotNull(enrollment);
    const assessment = await selectAssessmentByTid({
      course_instance_id: courseInstance.id,
      tid: 'hw20-afterCompleteVisibility',
    });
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
    await setEnrollmentStatus({ enrollment, status: 'left', authzData, requiredRole: ['System'] });
    await inviteStudentByUid({ ...enrollmentOptions, uid });

    const { $, ok } = await fetchCheerio(url);
    assert.isTrue(ok);
    assert.include($('h2').text(), name);
    assert.equal($('h2 .badge').text(), 'Invited');
    assert.equal($('[data-testid="scorebar"]').text(), '50%');
    assert.lengthOf($('button:contains("View gradebook as student")'), 0);
  });

  test('adds multiple labels to each pending invitation and deduplicates label IDs', async () => {
    const uids = ['label-invite-1@example.com', 'label-invite-2@example.com'];
    await finishInvitation(await invite(uids, [labels[0].id, labels[1].id, labels[0].id]));

    for (const uid of uids) {
      const enrollment = await findEnrollment(uid);
      assert.isNotNull(enrollment);
      assert.equal(enrollment.status, 'invited');
      assert.isNull(enrollment.user_id);
      assert.sameMembers(
        (await studentLabels.selectStudentLabelsForEnrollment(enrollment)).map((label) => label.id),
        labels.map((label) => label.id),
      );
    }
  });

  test('preserves invitations without label IDs', async () => {
    const uid = 'label-invite-none@example.com';
    await finishInvitation(await invite([uid]));
    const enrollment = await findEnrollment(uid);
    assert.isNotNull(enrollment);
    assert.equal(enrollment.status, 'invited');
    assert.isEmpty(await studentLabels.selectStudentLabelsForEnrollment(enrollment));
  });

  test('adds labels to existing invited and joined students without changing status or removing labels', async () => {
    const pendingUid = 'label-invite-existing@example.com';
    const pending = await inviteStudentByUid({
      uid: pendingUid,
      courseInstance,
      authzData,
      requiredRole: ['System'],
    });
    const user = await getOrCreateUser({
      uid: 'label-invite-joined@example.com',
      name: 'Joined Student',
      uin: null,
    });
    await ensureUncheckedEnrollment({
      userId: user.id,
      courseInstance,
      authzData,
      requiredRole: ['System'],
      actionDetail: 'implicit_joined',
    });
    await studentLabels.addLabelToEnrollment({ enrollment: pending, label: labels[0], authzData });

    await finishInvitation(await invite([pendingUid, user.uid], [labels[1].id]));
    await finishInvitation(await invite([pendingUid, user.uid], [labels[1].id]));
    const stillPending = await findEnrollment(pendingUid);
    const joined = await findEnrollment(user.uid);
    assert.isNotNull(stillPending);
    assert.isNotNull(joined);
    assert.equal(stillPending.status, 'invited');
    assert.equal(joined.status, 'joined');
    assert.sameMembers(
      (await studentLabels.selectStudentLabelsForEnrollment(stillPending)).map((label) => label.id),
      labels.map((label) => label.id),
    );
    assert.deepEqual(await studentLabels.selectStudentLabelsForEnrollment(joined), [labels[1]]);
  });

  test('rejects missing and cross-course-instance labels before inviting any students', async () => {
    const otherInstance = await selectCourseInstanceById('2');
    const otherLabel = await studentLabels.createStudentLabel({
      courseInstance: otherInstance,
      uuid: crypto.randomUUID(),
      name: 'Other instance',
      color: 'blue1',
    });
    for (const labelId of ['999999999', otherLabel.id]) {
      const uid = `label-invite-invalid-${labelId}@example.com`;
      const response = await invite([uid], [labels[0].id, labelId]);
      assert.equal(response.status, 400);
      assert.isNull(await findEnrollment(uid));
    }
  });

  test.each(['new', 'existing'] as const)(
    'rolls back failed label assignments for a %s student and continues the batch',
    async (kind) => {
      const failedUid = `label-invite-rollback-${kind}@example.com`;
      const successfulUid = `label-invite-after-failure-${kind}@example.com`;
      if (kind === 'existing') {
        await finishInvitation(await invite([failedUid]));
      }
      const originalEnrollment = await findEnrollment(failedUid);
      if (kind === 'existing') {
        assert.isNotNull(originalEnrollment);
      } else {
        assert.isNull(originalEnrollment);
      }
      const addLabel = studentLabels.addLabelToEnrollment;
      const spy = vi
        .spyOn(studentLabels, 'addLabelToEnrollment')
        .mockImplementationOnce(addLabel)
        .mockRejectedValueOnce(new Error('Label assignment failed'));
      try {
        await finishInvitation(
          await invite(
            [failedUid, successfulUid],
            labels.map((label) => label.id),
          ),
        );
        assert.deepEqual(await findEnrollment(failedUid), originalEnrollment);
        if (kind === 'existing') {
          assert.isNotNull(originalEnrollment);
          assert.isEmpty(await studentLabels.selectStudentLabelsForEnrollment(originalEnrollment));
        }
        const enrollment = await findEnrollment(successfulUid);
        assert.isNotNull(enrollment);
        assert.lengthOf(await studentLabels.selectStudentLabelsForEnrollment(enrollment), 2);
      } finally {
        spy.mockRestore();
      }
    },
  );
});
