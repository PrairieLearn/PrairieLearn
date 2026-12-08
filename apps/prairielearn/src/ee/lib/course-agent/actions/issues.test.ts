import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { z } from 'zod';

import { loadSqlEquiv, queryRows, queryScalar } from '@prairielearn/postgres';
import { IdSchema } from '@prairielearn/zod';

import { insertIssue } from '../../../../lib/issues.js';
import * as helperDb from '../../../../tests/helperDb.js';

import { type CourseActionTestFixture, setupCourseActionTest } from './test-helpers.js';

import { COURSE_AGENT_ACTIONS } from './index.js';

const sql = loadSqlEquiv(import.meta.url);

let fixture: CourseActionTestFixture;
let issueId: string;

beforeAll(async () => {
  fixture = await setupCourseActionTest();
});
afterAll(helperDb.after);

beforeEach(async () => {
  const variantId = await queryScalar(
    sql.insert_preview_variant,
    { user_id: fixture.owner.id },
    IdSchema,
  );
  issueId = await insertIssue({
    variantId,
    studentMessage: 'Test issue',
    instructorMessage: 'instructor-reported issue',
    manuallyReported: true,
    courseCaused: true,
    courseData: {},
    systemData: {},
    userId: fixture.owner.id,
    authnUserId: fixture.owner.id,
  });
});

const issueAuditLogs = (id: string) =>
  queryRows(
    sql.select_issue_audit_logs,
    { issue_id: id },
    z.object({
      authn_user_id: IdSchema,
      old_state: z.object({ open: z.boolean() }),
      new_state: z.object({ open: z.boolean() }),
    }),
  );

it('refuses missing targets or missing roles without partial writes', async () => {
  await expect(
    fixture.run('issues_close', { issue_ids: [issueId] }, fixture.student),
  ).rejects.toMatchObject({
    status: 403,
  });
  await expect(fixture.run('issues_close', { issue_ids: [issueId, '999999999'] })).rejects.toThrow(
    'no issue with ID 999999999',
  );
  expect(await issueAuditLogs(issueId)).toEqual([]);
});

it('closes and reopens issues once, auditing only actual state changes', async () => {
  expect(COURSE_AGENT_ACTIONS.issues_close.describe({ issue_ids: [issueId, '7', issueId] })).toBe(
    `Close issues #${issueId} and #7`,
  );
  await expect(fixture.run('issues_close', { issue_ids: [issueId] })).resolves.toEqual({
    summary: 'Closed 1 issue.',
  });
  await expect(fixture.run('issues_reopen', { issue_ids: [issueId] })).resolves.toEqual({
    summary: 'Reopened 1 issue.',
  });
  await expect(fixture.run('issues_reopen', { issue_ids: [issueId] })).resolves.toEqual({
    summary: 'Reopened 0 issues, and left 1 already open.',
  });
  expect(await issueAuditLogs(issueId)).toEqual([
    { authn_user_id: fixture.owner.id, old_state: { open: true }, new_state: { open: false } },
    { authn_user_id: fixture.owner.id, old_state: { open: false }, new_state: { open: true } },
  ]);
});
