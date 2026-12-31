import express from 'express';
import { afterAll, assert, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { withServer } from '@prairielearn/express-test-utils';
import {
  execute,
  executeRow,
  loadSqlEquiv,
  queryRow,
  queryRows,
  queryScalar,
} from '@prairielearn/postgres';
import { IdSchema } from '@prairielearn/zod';

import {
  type CourseInstance,
  type EnumLti13RosterSyncOperationStatus,
  type Lti13CourseInstance,
  Lti13CourseInstanceSchema,
  type Lti13Instance,
  Lti13InstanceSchema,
  Lti13RosterSyncOperationSchema,
  type User,
} from '../../lib/db-types.js';
import { selectCourseInstanceById } from '../../models/course-instances.js';
import * as helperCourse from '../../tests/helperCourse.js';
import * as helperDb from '../../tests/helperDb.js';
import { withConfig } from '../../tests/utils/config.js';
import { createUser, uniqueTestValue } from '../../tests/utils/enrollment-identity.js';
import { insertLti13User } from '../models/lti13-user.js';

import { STUDENT_ROLE } from './lti13-memberships.js';
import { RosterSyncSnapshotSchema } from './lti13-roster-sync-snapshot.js';
import { RosterSyncError, createManualRosterSync } from './lti13-roster-sync.js';

const sql = loadSqlEquiv(import.meta.url);

const CUSTOM_CLAIM = 'https://purl.imsglobal.org/spec/lti/claim/custom';
const INSTRUCTOR_ROLE = 'http://purl.imsglobal.org/vocab/lis/v2/membership#Instructor';
const TEST_USER_ROLE = 'http://purl.imsglobal.org/vocab/lti/system/person#TestUser';

function makeMember(sub: string, { uin = `uin-${sub}`, ...member }: Record<string, unknown> = {}) {
  return {
    user_id: sub,
    roles: [STUDENT_ROLE],
    name: `Student ${sub}`,
    email: `${sub}@example.com`,
    message: [{ [CUSTOM_CLAIM]: { uin } }],
    ...member,
  };
}

describe('createManualRosterSync', () => {
  let courseInstance: CourseInstance;
  let instructor: User;
  let lti13Instance: Lti13Instance;
  let link: Lti13CourseInstance;

  async function insertLink(course_instance_id: string) {
    return await queryRow(
      sql.insert_lti13_course_instance,
      {
        course_instance_id,
        lti13_instance_id: lti13Instance.id,
        context_id: uniqueTestValue('context'),
      },
      Lti13CourseInstanceSchema,
    );
  }

  beforeAll(async () => {
    await helperDb.before();
    await helperCourse.syncCourse();
    courseInstance = await selectCourseInstanceById('1');
    instructor = await createUser({ prefix: 'roster-instructor' });
    lti13Instance = await queryRow(
      sql.insert_lti13_instance,
      { institution_id: '1', uin_attribute: `["${CUSTOM_CLAIM}"]["uin"]` },
      Lti13InstanceSchema,
    );
    link = await insertLink(courseInstance.id);
  });

  afterAll(helperDb.after);

  beforeEach(async () => {
    await execute(sql.delete_operations);
  });

  async function selectOperations() {
    return await queryRows(sql.select_operations, Lti13RosterSyncOperationSchema);
  }

  /** Runs a sync against an LMS that serves each element of `pages` as a page of members. */
  async function syncRoster(
    pages: unknown[][],
    {
      lti13InstanceOverrides,
      linkOverrides,
    }: {
      lti13InstanceOverrides?: Partial<Lti13Instance>;
      linkOverrides?: Partial<Lti13CourseInstance>;
    } = {},
  ) {
    const requests: { rlid: unknown; authorization: string | undefined }[] = [];
    const app = express();
    app.get('/memberships', (req, res) => {
      requests.push({ rlid: req.query.rlid, authorization: req.get('authorization') });
      const page = Number(req.query.page ?? 0);
      if (page + 1 < pages.length) {
        res.set('Link', `</memberships?rlid=resource-link&page=${page + 1}>; rel="next"`);
      }
      res.json({ id: 'roster', context: { id: 'context' }, members: pages[page] });
    });

    let result: PromiseSettledResult<Awaited<ReturnType<typeof createManualRosterSync>>>;
    await withConfig({ devMode: true }, async () => {
      await withServer(app, async ({ url }) => {
        [result] = await Promise.allSettled([
          createManualRosterSync({
            instance: {
              lti13_instance: { ...lti13Instance, ...lti13InstanceOverrides },
              lti13_course_instance: {
                ...link,
                context_memberships_url: `${url}/memberships`,
                ...linkOverrides,
              },
            },
            created_by: instructor.id,
          }),
        ]);
      });
    });
    return { result: result!, requests };
  }

  function assertRejected(
    { result }: Awaited<ReturnType<typeof syncRoster>>,
    reason: RosterSyncError['reason'],
  ): RosterSyncError {
    assert(result.status === 'rejected');
    assert.instanceOf(result.reason, RosterSyncError);
    assert.equal(result.reason.reason, reason);
    return result.reason;
  }

  it('stores the active students from every page for review', async () => {
    const pages = [
      [
        makeMember('one', { status: 'Active', vendor_extension: { nested: [1, null] } }),
        makeMember('instructor', { roles: [INSTRUCTOR_ROLE], uin: null }),
        makeMember('test-user', { roles: [STUDENT_ROLE, TEST_USER_ROLE], uin: '$Canvas.user.id' }),
      ],
      [
        // Members who aren't active students can't make the roster invalid.
        makeMember('inactive', { status: 'Inactive', uin: 'uin-one' }),
        makeMember('one', { status: 'Deleted' }),
        makeMember('two', { name: undefined, email: undefined }),
      ],
      [makeMember('three', { status: 'ACTIVE' })],
    ];
    const { result, requests } = await syncRoster(pages);

    assert(result.status === 'fulfilled');
    assert.deepEqual(
      requests,
      Array.from({ length: 3 }, () => ({
        rlid: 'resource-link',
        authorization: 'Bearer test-token',
      })),
    );

    const operations = await selectOperations();
    assert.lengthOf(operations, 1);
    const [operation] = operations;
    assert.equal(operation.id, result.value.id);
    assert.equal(operation.status, 'pending');
    assert.equal(operation.created_by, instructor.id);
    assert.equal(operation.course_instance_id, courseInstance.id);
    assert.equal(operation.lti13_course_instance_id, link.id);

    const snapshot = RosterSyncSnapshotSchema.parse(operation);
    assert.deepEqual(snapshot.roster.members, [
      { sub: 'one', uin: 'uin-one', name: 'Student one', email: 'one@example.com' },
      { sub: 'two', uin: 'uin-two', name: null, email: null },
      { sub: 'three', uin: 'uin-three', name: 'Student three', email: 'three@example.com' },
    ]);
    assert.deepEqual(
      snapshot.roster_data.pages,
      // The LMS sent these pages as JSON, which drops undefined values.
      JSON.parse(
        JSON.stringify(
          pages.map((members) => ({ id: 'roster', context: { id: 'context' }, members })),
        ),
      ),
    );
  });

  it.each([
    {
      reason: 'roster_sync_not_allowed',
      lti13InstanceOverrides: { roster_sync_allowed: false },
    },
    { reason: 'uin_attribute_missing', lti13InstanceOverrides: { uin_attribute: '' } },
    { reason: 'resource_link_id_missing', linkOverrides: { resource_link_id: null } },
    { reason: 'memberships_url_missing', linkOverrides: { context_memberships_url: null } },
  ] as const)(
    'refuses to fetch the roster when the link is ineligible: $reason',
    async ({ reason, ...overrides }) => {
      const sync = await syncRoster([[makeMember('one')]], overrides);
      assertRejected(sync, reason);
      assert.isEmpty(sync.requests);
    },
  );

  it.each([
    {
      name: 'a member is malformed',
      reason: 'invalid_response',
      members: [makeMember('one'), { user_id: 'two' }],
      message: "couldn't read",
    },
    {
      name: 'nobody is an active student',
      reason: 'no_students',
      members: [
        makeMember('instructor', { roles: [INSTRUCTOR_ROLE] }),
        makeMember('inactive', { status: 'Inactive' }),
      ],
      message: "didn't list any active students",
    },
    {
      name: 'a UIN is unexpanded',
      reason: 'unusable_uin',
      members: [makeMember('one'), makeMember('two', { uin: '$Canvas.user.sisIntegrationId' })],
      message: 'these students: Student two (two@example.com).',
    },
    {
      name: 'a member has conflicting UINs',
      reason: 'unusable_uin',
      members: [
        makeMember('one'),
        makeMember('two', {
          message: [{ [CUSTOM_CLAIM]: { uin: 'a' } }, { [CUSTOM_CLAIM]: { uin: 'b' } }],
        }),
      ],
      message: 'these students: Student two (two@example.com).',
    },
    {
      name: 'the LMS sends no UINs',
      reason: 'unusable_uin',
      members: [
        makeMember('one', { message: undefined }),
        makeMember('two', { message: undefined }),
      ],
      message: 'for any student',
    },
    {
      name: 'a sub is duplicated',
      reason: 'duplicate_sub',
      members: [makeMember('one'), makeMember('two'), makeMember('two', { uin: 'other' })],
      message: 'Student two (two@example.com), Student two (two@example.com).',
    },
    {
      name: 'a UIN is duplicated',
      reason: 'duplicate_uin',
      members: [makeMember('one'), makeMember('two'), makeMember('three', { uin: 'uin-two' })],
      message: 'Student two (two@example.com), Student three (three@example.com).',
    },
  ] as const)('rejects the whole roster when $name', async ({ reason, members, message }) => {
    // Splitting the members across pages checks that validation covers the complete roster.
    const sync = await syncRoster(members.map((member) => [member]));
    assert.include(assertRejected(sync, reason).message, message);
    assert.isEmpty(await selectOperations());
  });

  it('limits how many students an error names', async () => {
    const sync = await syncRoster([
      [
        makeMember('valid'),
        ...Array.from({ length: 12 }, (_, i) => makeMember(`${i}`, { uin: null })),
      ],
    ]);
    const { message } = assertRejected(sync, 'unusable_uin');
    assert.include(message, 'Student 9 (9@example.com), and 2 more.');
    assert.notInclude(message, 'Student 10');
  });

  describe('when members match PrairieLearn users', () => {
    async function createBoundUser(sub: string) {
      const user = await createUser({ prefix: 'roster-student' });
      await insertLti13User({ user_id: user.id, lti13_instance_id: lti13Instance.id, sub });
      return user;
    }

    it('accepts members whose sub and UIN match at most one user', async () => {
      const bound = await createBoundUser('bound');
      const unbound = await createUser({ prefix: 'roster-student' });
      const { result } = await syncRoster([
        [
          makeMember('bound', { uin: bound.uin }),
          makeMember('unbound', { uin: unbound.uin }),
          makeMember('unknown'),
        ],
      ]);
      assert.equal(result.status, 'fulfilled');
    });

    it('rejects the whole roster when a sub and UIN match different users', async () => {
      await createBoundUser('two-users');
      const other = await createUser({ prefix: 'roster-student' });
      const sync = await syncRoster([
        [makeMember('one'), makeMember('two-users', { uin: other.uin })],
      ]);
      assert.include(
        assertRejected(sync, 'conflicting_users').message,
        ': Student two-users (two-users@example.com).',
      );
      assert.isEmpty(await selectOperations());
    });

    it("rejects the whole roster when the UIN of a sub's user is different", async () => {
      await createBoundUser('different-uin');
      assertRejected(await syncRoster([[makeMember('different-uin')]]), 'conflicting_users');
    });

    it("accepts a member whose sub's user has no UIN, unless another user has it", async () => {
      const user = await createBoundUser('no-uin');
      await executeRow(sql.clear_user_uin, { user_id: user.id });
      const { result } = await syncRoster([[makeMember('no-uin')]]);
      assert.equal(result.status, 'fulfilled');

      const other = await createUser({ prefix: 'roster-student' });
      assertRejected(
        await syncRoster([[makeMember('no-uin', { uin: other.uin })]]),
        'conflicting_users',
      );
    });
  });

  it('stores nothing if the LTI link was removed while its roster was being fetched', async () => {
    const removedLink = await insertLink(courseInstance.id);
    await executeRow(sql.delete_lti13_course_instance, { id: removedLink.id });

    assertRejected(
      await syncRoster([[makeMember('one')]], { linkOverrides: { id: removedLink.id } }),
      'link_removed',
    );
    assert.isEmpty(await selectOperations());
  });

  it('invalidates only the pending automatic operations of the course instance', async () => {
    const otherLink = await insertLink(courseInstance.id);
    const otherCourseInstanceLink = await insertLink(
      await queryScalar(
        sql.select_other_course_instance_id,
        { course_instance_id: courseInstance.id },
        IdSchema,
      ),
    );

    async function insertAutomaticOperation(
      { id, course_instance_id }: Lti13CourseInstance,
      status: EnumLti13RosterSyncOperationStatus,
    ) {
      return await queryScalar(
        sql.insert_operation,
        { course_instance_id, lti13_course_instance_id: id, status },
        IdSchema,
      );
    }
    const { result: earlierResult } = await syncRoster([[makeMember('one')]]);
    assert(earlierResult.status === 'fulfilled');
    const automatic = await insertAutomaticOperation(link, 'pending');
    const otherLinkAutomatic = await insertAutomaticOperation(otherLink, 'pending');
    const appliedAutomatic = await insertAutomaticOperation(link, 'applied');
    const otherCourseInstanceAutomatic = await insertAutomaticOperation(
      otherCourseInstanceLink,
      'pending',
    );

    const { result } = await syncRoster([[makeMember('one')]]);
    assert(result.status === 'fulfilled');

    const operations = await selectOperations();
    expect(Object.fromEntries(operations.map(({ id, status }) => [id, status]))).toEqual({
      [automatic]: 'invalidated',
      [otherLinkAutomatic]: 'invalidated',
      [appliedAutomatic]: 'applied',
      [earlierResult.value.id]: 'pending',
      [otherCourseInstanceAutomatic]: 'pending',
      [result.value.id]: 'pending',
    });
  });
});
