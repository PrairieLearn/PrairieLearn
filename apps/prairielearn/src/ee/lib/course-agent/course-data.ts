import pg from 'pg';
import { z } from 'zod';

import { HttpStatusError } from '@prairielearn/error';
import * as sqldb from '@prairielearn/postgres';

import {
  type CoursePageAuthzDataSchema,
  type Role,
  hasRole,
  isCourseInstanceRole,
} from '../../../lib/authz-data-lib.js';
import type { Course } from '../../../lib/db-types.js';
import {
  type CourseInstanceAuthz,
  selectCourseInstancesWithStaffAccess,
} from '../../../models/course-instances.js';
import { COURSE_DATA_DATASETS, isCourseDataset } from '../../routers/courseAgentData/datasets.js';
import { selectCourseDatasetRowsQuery } from '../../routers/courseAgentData/query.js';

type CoursePageAuthzData = z.infer<typeof CoursePageAuthzDataSchema>;

// Rows are serialized as they are; the dataset test checks their shape against each schema.
const RowSchema = z.custom<Record<string, unknown>>();

// Caps how long a request can hold a connection, including time spent reading rows. Shorter than
// the course agent's 120-second request timeout, so a slow query fails with a reason.
const QUERY_TIMEOUT_MS = 60_000;

// Rows read from the database at a time. A row with a large column, such as a submitted answer,
// can be megabytes.
const BATCH_SIZE = 1000;
const LARGE_BATCH_SIZE = 10;

/** Whether the user has one of `requiredRole` in this course instance. */
function hasRoleInCourseInstance(
  authzData: CoursePageAuthzData,
  courseInstance: CourseInstanceAuthz,
  requiredRole: Role[],
) {
  return hasRole(
    {
      ...authzData,
      has_course_instance_permission_view: courseInstance.has_course_instance_permission_view,
      has_course_instance_permission_edit: courseInstance.has_course_instance_permission_edit,
    },
    requiredRole,
  );
}

/** Error message for an agent when the user lacks `requiredRole`. */
function missingRoleMessage(requiredRole: Role[]) {
  const where = requiredRole.some(isCourseInstanceRole)
    ? 'in at least one course instance'
    : 'to the course';
  return `The instructor needs ${requiredRole.join(' or ')} access ${where} for this, which they do not have. Tell them, and do not retry. A course Owner can grant it on the Staff page.`;
}

/**
 * Opens the rows of one course dataset that the user may read, for the course agent's data route
 * and the MCP server's `get_course_data`. A request the agent can correct, or a role the user
 * lacks, is an `HttpStatusError` whose message is written for the agent. The caller must call
 * `close` once it stops reading, which releases the database connection.
 */
export async function openCourseDatasetRows({
  course,
  authzData,
  dataset: name,
  request,
}: {
  course: Course;
  authzData: CoursePageAuthzData;
  dataset: string;
  request: unknown;
}) {
  if (!isCourseDataset(name)) {
    throw new HttpStatusError(
      404,
      `Unknown dataset "${name}". Datasets: ${Object.keys(COURSE_DATA_DATASETS).join(', ')}.`,
    );
  }
  const dataset = COURSE_DATA_DATASETS[name];
  // Unlike parseRequestBody's generic message, Zod's explains what is allowed, such as the
  // dataset's columns, so the agent can correct its request.
  const body = dataset.querySchema.safeParse(request);
  if (!body.success) throw new HttpStatusError(400, z.prettifyError(body.error));

  let readableCourseInstances: CourseInstanceAuthz[] | null = null;
  if (dataset.requiredRole.some(isCourseInstanceRole)) {
    const courseInstances = await selectCourseInstancesWithStaffAccess({ course, authzData });
    const permitted = courseInstances.filter((ci) =>
      hasRoleInCourseInstance(authzData, ci, dataset.requiredRole),
    );
    // A course with no course instances has no rows, so return none rather than a 403.
    if (courseInstances.length > 0 && permitted.length === 0) {
      throw new HttpStatusError(403, missingRoleMessage(dataset.requiredRole));
    }
    readableCourseInstances = permitted;
  } else if (!hasRole(authzData, dataset.requiredRole)) {
    throw new HttpStatusError(403, missingRoleMessage(dataset.requiredRole));
  }

  const { rawSqlQuery, params } = selectCourseDatasetRowsQuery(dataset.query, body.data, {
    courseInstanceIds: readableCourseInstances?.map((ci) => ci.id) ?? null,
  });
  const timeout = AbortSignal.timeout(QUERY_TIMEOUT_MS);
  const cursor = await sqldb.queryCursor(
    rawSqlQuery,
    { ...params, course_id: course.id },
    RowSchema,
    { signal: timeout },
  );
  const large = body.data.select.some((column) => dataset.largeColumns.has(column));
  const batches = cursor.iterate(large ? LARGE_BATCH_SIZE : BATCH_SIZE);
  // Fetch the first batch now, while an error can still be reported: a filter value Postgres
  // can't convert to its column's type (class 22, data exception), or the timeout.
  let first: IteratorResult<Record<string, unknown>[]>;
  try {
    first = await batches.next();
  } catch (err) {
    if (err instanceof pg.DatabaseError && err.code?.startsWith('22')) {
      throw new HttpStatusError(400, err.message);
    }
    if (timeout.aborted) {
      throw new HttpStatusError(
        400,
        `The query took longer than ${QUERY_TIMEOUT_MS / 1000} seconds. Add filters, such as course_instance_id or assessment_id.`,
      );
    }
    throw err;
  }
  return {
    /** The course instances whose rows are included, or null if the dataset isn't limited to some. */
    courseInstances: readableCourseInstances,
    limit: body.data.limit,
    /** Aborts once the query has run too long, including time spent reading its rows. */
    timeout,
    rows: (async function* () {
      if (!first.done) yield* first.value;
      for await (const rows of batches) yield* rows;
    })(),
    // If the caller stops before reading, `rows` never runs and so never closes the cursor, which
    // would keep its database connection.
    close: async () => {
      await batches.return(undefined);
    },
  };
}

/** How the course instances whose rows were included are named to an agent. */
export function describeCourseInstances(courseInstances: CourseInstanceAuthz[]) {
  return courseInstances
    .map((ci) => (ci.long_name ? `${ci.short_name}: ${ci.long_name}` : ci.short_name))
    .join(', ');
}
