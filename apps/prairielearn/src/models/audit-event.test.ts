import { afterEach, assert, beforeEach, describe, expect, it } from 'vitest';

import { runInTransactionAsync } from '@prairielearn/postgres';

import * as helperCourse from '../tests/helperCourse.js';
import * as helperDb from '../tests/helperDb.js';
import { getOrCreateUser } from '../tests/utils/auth.js';
import { createGroupWithMember } from '../tests/utils/group.js';

import { selectAssessmentQuestionById } from './assessment-question.js';
import { selectAssessmentById, selectAssessmentByShortName } from './assessment.js';
import { insertAuditEvent, insertAuditEvents, selectAuditEvents } from './audit-event.js';
import { selectUserById } from './user.js';

describe('audit-event', () => {
  beforeEach(async function () {
    await helperDb.before();
    await helperCourse.syncCourse();
  });

  afterEach(async function () {
    await helperDb.after();
  });

  describe('insertAuditEvent', () => {
    it('inserts a basic audit event successfully', async () => {
      const user = await getOrCreateUser({
        uid: 'student@example.com',
        name: 'Example Student',
        uin: 'student',
        email: 'student@example.com',
      });

      const { date: _date, ...auditEvent } = await insertAuditEvent({
        action: 'insert',
        tableName: 'users',
        rowId: '1',
        agentAuthnUserId: '1',
        agentUserId: '1',
        subjectUserId: user.id,
        courseInstanceId: '1',
        actionDetail: null,
        newRow: await selectUserById('1'),
        context: { test: 'basic' },
      });
      expect(auditEvent).toMatchInlineSnapshot(`
        {
          "action": "insert",
          "action_detail": null,
          "agent_authn_user_id": "1",
          "agent_user_id": "1",
          "assessment_id": null,
          "assessment_instance_id": null,
          "assessment_question_id": null,
          "context": {
            "test": "basic",
          },
          "course_id": "1",
          "course_instance_id": "1",
          "enrollment_id": null,
          "group_id": null,
          "id": "1",
          "institution_id": "1",
          "new_row": {
            "email": "student@example.com",
            "id": "1",
            "institution_id": "1",
            "lti_context_id": null,
            "lti_course_instance_id": null,
            "lti_user_id": null,
            "name": "Example Student",
            "stripe_customer_id": null,
            "terms_accepted_at": null,
            "uid": "student@example.com",
            "uin": "student",
          },
          "old_row": null,
          "row_id": "1",
          "subject_user_id": "1",
          "table_name": "users",
        }
      `);
    });

    it('uses default values for optional parameters', async () => {
      const user = await getOrCreateUser({
        uid: 'default@example.com',
        name: 'Default User',
        uin: 'default',
        email: 'default@example.com',
      });

      const { date: _date, ...auditEvent } = await insertAuditEvent({
        action: 'insert',
        tableName: 'users',
        rowId: '1',
        agentAuthnUserId: null,
        agentUserId: null,
        subjectUserId: user.id,
        newRow: { test: 'default user data' },
      });
      expect(auditEvent).toMatchInlineSnapshot(`
        {
          "action": "insert",
          "action_detail": null,
          "agent_authn_user_id": null,
          "agent_user_id": null,
          "assessment_id": null,
          "assessment_instance_id": null,
          "assessment_question_id": null,
          "context": {},
          "course_id": null,
          "course_instance_id": null,
          "enrollment_id": null,
          "group_id": null,
          "id": "1",
          "institution_id": null,
          "new_row": {
            "test": "default user data",
          },
          "old_row": null,
          "row_id": "1",
          "subject_user_id": "1",
          "table_name": "users",
        }
      `);
    });

    it('fills in missing fields for assessments', async () => {
      const user = await getOrCreateUser({
        uid: 'instructor@example.com',
        name: 'Instructor',
        uin: 'instructor',
        email: 'instructor@example.com',
      });

      const assessment = await selectAssessmentById('1');

      const auditEvent = await insertAuditEvent({
        action: 'insert',
        tableName: 'assessments',
        rowId: '1',
        agentAuthnUserId: '1',
        agentUserId: '1',
        subjectUserId: user.id,
        assessmentId: assessment.id,
        newRow: { title: 'Midterm 1' },
      });
      assert.equal(auditEvent.course_id, '1');
      assert.equal(auditEvent.course_instance_id, assessment.course_instance_id);
      assert.equal(auditEvent.assessment_id, '1');
      assert.equal(auditEvent.institution_id, '1');
    });

    it('infers the group and its assessment from the group row ID', async () => {
      await runInTransactionAsync(async () => {
        const { group, student, assessment } = await createGroupWithMember();
        const event = await insertAuditEvent({
          action: 'insert',
          tableName: 'groups',
          rowId: group.id,
          agentAuthnUserId: student.id,
          agentUserId: student.id,
          newRow: group,
        });
        assert.equal(event.group_id, group.id);
        assert.equal(event.assessment_id, assessment.id);
        assert.equal(event.course_instance_id, assessment.course_instance_id);
      });
    });

    it('fills in missing fields for assessment questions', async () => {
      const user = await getOrCreateUser({
        uid: 'student2@example.com',
        name: 'Example Student 2',
        uin: 'student2',
        email: 'student2@example.com',
      });

      const assessmentQuestion = await selectAssessmentQuestionById('1');
      const assessment = await selectAssessmentById(assessmentQuestion.assessment_id);

      const auditEvent = await insertAuditEvent({
        action: 'insert',
        tableName: 'assessment_questions',
        rowId: '1',
        agentAuthnUserId: '1',
        agentUserId: '1',
        subjectUserId: user.id,
        assessmentQuestionId: assessmentQuestion.id,
        newRow: { status: 'active' },
      });
      assert.equal(auditEvent.course_id, '1');
      assert.equal(auditEvent.course_instance_id, assessment.course_instance_id);
      assert.equal(auditEvent.assessment_id, assessment.id);
      assert.equal(auditEvent.assessment_question_id, '1');
      assert.equal(auditEvent.institution_id, '1');
    });
  });

  describe('insertAuditEvents', () => {
    it('returns an empty array for empty input', async () => {
      assert.deepEqual(await insertAuditEvents([]), []);
    });

    it('inserts events in order with per-row inference and hard-deleted enrollment safety', async () => {
      const user = await getOrCreateUser({
        uid: 'batch@example.com',
        name: 'Batch User',
        uin: 'batch',
        email: 'batch@example.com',
      });
      const assessment2 = await selectAssessmentByShortName({
        course_instance_id: '2',
        short_name: 'hw1-sharing',
      });
      const assessmentQuestion1 = await selectAssessmentQuestionById('1');
      const assessment1 = await selectAssessmentById(assessmentQuestion1.assessment_id);

      const events = await insertAuditEvents([
        {
          action: 'insert',
          tableName: 'assessments',
          rowId: assessment2.id,
          agentAuthnUserId: '1',
          agentUserId: '1',
          subjectUserId: user.id,
          newRow: { title: 'Batch assessment' },
        },
        {
          action: 'insert',
          tableName: 'assessment_questions',
          rowId: assessmentQuestion1.id,
          agentAuthnUserId: '1',
          agentUserId: '1',
          subjectUserId: user.id,
          newRow: { status: 'active' },
        },
        {
          action: 'delete',
          actionDetail: 'invitation_deleted',
          tableName: 'enrollments',
          rowId: '999999',
          agentAuthnUserId: '1',
          agentUserId: '1',
          subjectUserId: null,
          courseInstanceId: '1',
          oldRow: { status: 'invited' },
        },
      ]);

      assert.equal(events.length, 3);
      assert.deepEqual(
        events.map((e) => e.table_name),
        ['assessments', 'assessment_questions', 'enrollments'],
      );
      assert.isTrue(BigInt(events[0].id) < BigInt(events[1].id));
      assert.isTrue(BigInt(events[1].id) < BigInt(events[2].id));

      assert.equal(events[0].assessment_id, assessment2.id);
      assert.equal(events[0].course_instance_id, '2');
      assert.isNull(events[0].assessment_question_id);

      assert.equal(events[1].assessment_question_id, assessmentQuestion1.id);
      assert.equal(events[1].assessment_id, assessment1.id);
      assert.equal(events[1].course_instance_id, assessment1.course_instance_id);

      assert.isNull(events[2].enrollment_id);
      assert.equal(events[2].row_id, '999999');
      assert.equal(events[2].course_instance_id, '1');
      assert.equal(events[2].course_id, '1');
      assert.equal(events[2].institution_id, '1');
    });

    it('validates every event before inserting any rows', async () => {
      const user = await getOrCreateUser({
        uid: 'batch-invalid@example.com',
        name: 'Batch Invalid User',
        uin: 'batch-invalid',
        email: 'batch-invalid@example.com',
      });

      await expect(
        insertAuditEvents([
          {
            action: 'insert',
            tableName: 'users',
            rowId: user.id,
            agentAuthnUserId: '1',
            agentUserId: '1',
            subjectUserId: user.id,
            courseInstanceId: '1',
            newRow: user,
          },
          {
            action: 'update',
            tableName: 'users',
            rowId: user.id,
            agentAuthnUserId: '1',
            agentUserId: '1',
            subjectUserId: user.id,
          },
        ]),
      ).rejects.toThrow('old_row is required for update and delete actions');

      const stored = await selectAuditEvents({
        subject_user_id: user.id,
        table_names: ['users'],
        course_instance_id: '1',
      });
      assert.deepEqual(stored, []);
    });
  });

  describe('selectAuditEvents', () => {
    it('throws error when both subject_user_id and agent_authn_user_id are provided', async () => {
      try {
        await selectAuditEvents({
          subject_user_id: '1',
          agent_authn_user_id: '1',
          table_names: ['users'],
          course_instance_id: '1',
        });
        assert.fail('Expected error to be thrown');
      } catch (error: any) {
        assert.match(
          error.message,
          /subject_user_id and agent_authn_user_id cannot both be provided/,
        );
      }
    });

    it('throws error when neither subject_user_id nor agent_authn_user_id are provided', async () => {
      try {
        await selectAuditEvents({
          table_names: ['users'],
          course_instance_id: '1',
        });
        assert.fail('Expected error to be thrown');
      } catch (error: any) {
        assert.match(error.message, /subject_user_id or agent_authn_user_id must be provided/);
      }
    });

    it('returns empty array when no audit events exist', async () => {
      const user = await getOrCreateUser({
        uid: 'student@example.com',
        name: 'Example Student',
        uin: 'student',
        email: 'student@example.com',
      });

      const result = await selectAuditEvents({
        subject_user_id: user.id,
        table_names: ['users'],
        course_instance_id: '1',
      });

      assert.deepEqual(result, []);
    });

    it('returns audit events for a single table name', async () => {
      const user = await getOrCreateUser({
        uid: 'student@example.com',
        name: 'Example Student',
        uin: 'student',
        email: 'student@example.com',
      });

      // Insert test audit events
      const auditEvent1 = await insertAuditEvent({
        action: 'insert',
        tableName: 'users',
        rowId: '1',
        agentAuthnUserId: '1',
        agentUserId: '1',
        subjectUserId: user.id,
        courseInstanceId: '1',
        newRow: await selectUserById('1'),
        context: { test: 'data1' },
      });

      const auditEvent2 = await insertAuditEvent({
        action: 'update',
        tableName: 'users',
        rowId: '1',
        agentAuthnUserId: '1',
        agentUserId: '1',
        subjectUserId: user.id,
        courseInstanceId: '1',
        actionDetail: 'TEST_VALUE' as any,
        oldRow: { test: 'old data' },
        context: { test: 'data2' },
      });

      const result = await selectAuditEvents({
        subject_user_id: user.id,
        table_names: ['users'],
        course_instance_id: '1',
      });

      assert.equal(result.length, 2);
      // Results should be ordered by date DESC
      assert.equal(result[0].id, auditEvent2.id);
      assert.equal(result[1].id, auditEvent1.id);
    });

    it('returns audit events for multiple table names', async () => {
      const user = await getOrCreateUser({
        uid: 'student@example.com',
        name: 'Example Student',
        uin: 'student',
        email: 'student@example.com',
      });

      // Insert test audit events for different tables
      const usersAuditEvent = await insertAuditEvent({
        action: 'insert',
        tableName: 'users',
        rowId: '1',
        agentAuthnUserId: '1',
        agentUserId: '1',
        subjectUserId: user.id,
        courseInstanceId: '1',
        newRow: { test: 'new user data' },
        context: { test: 'users' },
      });

      const enrollmentsAuditEvent = await insertAuditEvent({
        action: 'insert',
        actionDetail: 'implicit_joined',
        tableName: 'enrollments',
        rowId: '1',
        agentAuthnUserId: '1',
        agentUserId: '1',
        subjectUserId: user.id,
        courseInstanceId: '1',
        newRow: { test: 'new enrollment data' },
        context: { test: 'enrollments' },
      });

      // Insert an audit event for a table not in the list
      await insertAuditEvent({
        action: 'insert',
        tableName: 'assessments',
        rowId: '1',
        agentAuthnUserId: '1',
        agentUserId: '1',
        subjectUserId: user.id,
        courseInstanceId: '1',
        assessmentId: '1',
        newRow: { test: 'new assessment data' },
        context: { test: 'assessments' },
      });

      const result = await selectAuditEvents({
        subject_user_id: user.id,
        table_names: ['users', 'enrollments'],
        course_instance_id: '1',
      });

      assert.equal(result.length, 2);
      // Results should be ordered by date DESC
      assert.equal(result[0].id, enrollmentsAuditEvent.id);
      assert.equal(result[1].id, usersAuditEvent.id);
    });

    it('filters by course_instance_id correctly', async () => {
      const user = await getOrCreateUser({
        uid: 'student@example.com',
        name: 'Example Student',
        uin: 'student',
        email: 'student@example.com',
      });

      // Insert audit events for different course instances
      await insertAuditEvent({
        action: 'insert',
        tableName: 'users',
        rowId: '1',
        agentAuthnUserId: '1',
        agentUserId: '1',
        subjectUserId: user.id,
        courseInstanceId: '1',
        newRow: { test: 'course1 user data' },
        context: { test: 'course1' },
      });

      await insertAuditEvent({
        action: 'insert',
        tableName: 'users',
        rowId: '1',
        agentAuthnUserId: '1',
        agentUserId: '1',
        subjectUserId: user.id,
        courseInstanceId: '2',
        newRow: { test: 'course2 user data' },
        context: { test: 'course2' },
      });

      const result = await selectAuditEvents({
        subject_user_id: user.id,
        table_names: ['users'],
        course_instance_id: '1',
      });

      assert.equal(result.length, 1);
      assert.equal(result[0].course_instance_id, '1');
    });

    it('filters by subject_user_id correctly', async () => {
      const user1 = await getOrCreateUser({
        uid: 'student1@example.com',
        name: 'Example Student 1',
        uin: 'student1',
        email: 'student1@example.com',
      });

      const user2 = await getOrCreateUser({
        uid: 'student2@example.com',
        name: 'Example Student 2',
        uin: 'student2',
        email: 'student2@example.com',
      });

      // Insert audit events for different users
      await insertAuditEvent({
        action: 'insert',
        tableName: 'users',
        rowId: '1',
        agentAuthnUserId: '1',
        agentUserId: '1',
        subjectUserId: user1.id,
        courseInstanceId: '1',
        newRow: user1,
        context: { test: 'user1' },
      });

      await insertAuditEvent({
        action: 'insert',
        tableName: 'users',
        rowId: '1',
        agentAuthnUserId: '1',
        agentUserId: '1',
        subjectUserId: user2.id,
        courseInstanceId: '1',
        context: user2,
        newRow: await selectUserById('1'),
      });

      const result = await selectAuditEvents({
        subject_user_id: user1.id,
        table_names: ['users'],
        course_instance_id: '1',
      });

      assert.equal(result.length, 1);
      assert.equal(result[0].subject_user_id, user1.id);
    });

    it('orders results by date DESC', async () => {
      const user = await getOrCreateUser({
        uid: 'student@example.com',
        name: 'Example Student',
        uin: 'student',
        email: 'student@example.com',
      });

      const olderEvent = await insertAuditEvent({
        action: 'insert',
        tableName: 'users',
        rowId: '1',
        agentAuthnUserId: '1',
        agentUserId: '1',
        subjectUserId: user.id,
        courseInstanceId: '1',
        newRow: { test: 'older user data' },
        context: { test: 'older' },
      });

      const newerEvent = await insertAuditEvent({
        action: 'update',
        tableName: 'users',
        rowId: '1',
        agentAuthnUserId: '1',
        agentUserId: '1',
        subjectUserId: user.id,
        courseInstanceId: '1',
        actionDetail: 'TEST_VALUE' as any,
        oldRow: { test: 'old data' },
        context: { test: 'newer' },
      });

      const result = await selectAuditEvents({
        subject_user_id: user.id,
        table_names: ['users'],
        course_instance_id: '1',
      });

      assert.equal(result.length, 2);
      // Newer event should come first
      assert.equal(result[0].id, newerEvent.id);
      assert.equal(result[1].id, olderEvent.id);
    });

    it('handles selectAuditEvents with agent_authn_user_id correctly', async () => {
      // Insert audit event with undefined subject_user_id
      const user = await getOrCreateUser({
        uid: 'student@example.com',
        name: 'Example Student',
        uin: 'student',
        email: 'student@example.com',
      });

      await insertAuditEvent({
        action: 'insert',
        tableName: 'users',
        rowId: '1',
        agentAuthnUserId: '1',
        agentUserId: '1',
        subjectUserId: user.id,
        courseInstanceId: '1',
        newRow: { test: 'new user data' },
        context: { test: 'null_user' },
      });

      const result = await selectAuditEvents({
        agent_authn_user_id: '1',
        table_names: ['users'],
        course_instance_id: '1',
      });

      assert.equal(result.length, 1);
    });

    it('includes all audit event fields in result', async () => {
      const user = await getOrCreateUser({
        uid: 'student@example.com',
        name: 'Example Student',
        uin: 'student',
        email: 'student@example.com',
      });

      const { date: _date, ...auditEvent } = await insertAuditEvent({
        action: 'update',
        tableName: 'users',
        rowId: '1',
        subjectUserId: user.id,
        courseInstanceId: '1',
        actionDetail: 'TEST_VALUE' as any,
        context: { test: 'full_fields' },
        oldRow: { name: 'Old Name' },
        newRow: { name: 'New Name' },
        agentAuthnUserId: '1',
        agentUserId: '1',
        institutionId: '1',
        courseId: '1',
        assessmentId: '1',
        assessmentInstanceId: '1',
        assessmentQuestionId: '1',
        groupId: '1',
      });
      const result = await selectAuditEvents({
        subject_user_id: user.id,
        table_names: ['users'],
        course_instance_id: '1',
      });

      assert.equal(result[0].id, auditEvent.id);
      expect(auditEvent).toMatchInlineSnapshot(`
        {
          "action": "update",
          "action_detail": "TEST_VALUE",
          "agent_authn_user_id": "1",
          "agent_user_id": "1",
          "assessment_id": "1",
          "assessment_instance_id": "1",
          "assessment_question_id": "1",
          "context": {
            "test": "full_fields",
          },
          "course_id": "1",
          "course_instance_id": "1",
          "enrollment_id": null,
          "group_id": null,
          "id": "1",
          "institution_id": "1",
          "new_row": {
            "name": "New Name",
          },
          "old_row": {
            "name": "Old Name",
          },
          "row_id": "1",
          "subject_user_id": "1",
          "table_name": "users",
        }
      `);
    });
  });
});
