import pg from 'pg';
import { z } from 'zod';

import { HttpStatusError } from '@prairielearn/error';
import * as sqldb from '@prairielearn/postgres';

import { type CoursePageAuthzDataSchema, hasRole } from '../../../lib/authz-data-lib.js';
import type { Course } from '../../../lib/db-types.js';
import {
  type CourseInstanceAuthz,
  hasCourseInstanceRole,
  selectCourseInstancesWithStaffAccess,
} from '../../../models/course-instances.js';

import { COURSE_DATA_DATASETS, isCourseDataset, isStudentData } from './course-data/datasets.js';
import { selectCourseDatasetRowsQuery } from './course-data/query.js';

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

// The most bytes of course instance names a note lists, URI-encoded as in the course agent's header,
// before it counts the rest. Two lists keep a note well within HTTP header limits.
const MAX_NAME_BYTES = 1500;

/** Names course instances by their directory names, which the agent can filter by. */
function describeCourseInstances(courseInstances: CourseInstanceAuthz[]) {
  const names: string[] = [];
  let bytes = 0;
  for (const ci of courseInstances) {
    bytes += encodeURIComponent(`${ci.short_name}, `).length;
    if (bytes > MAX_NAME_BYTES) break;
    names.push(ci.short_name);
  }
  const more = courseInstances.length - names.length;
  if (more === 0) return names.join(', ');
  return names.length > 0
    ? `${names.join(', ')}, and ${more} more`
    : `${more} course instances with long names`;
}

/**
 * Opens the rows of one course dataset that the user may read. A request the agent can correct, or
 * a role the user lacks, is an `HttpStatusError` whose message is written for the agent. The
 * caller must call `close` once it stops reading, which releases the database connection.
 *
 * `notes` describe the result, such as course instances whose rows were left out. The agent needs
 * them to read the rows correctly, so every caller passes them on as they are.
 */
export async function openCourseDatasetRows({
  course,
  authzData,
  dataset: name,
  request,
  approveStudentDataRead,
}: {
  course: Course;
  authzData: CoursePageAuthzData;
  dataset: string;
  request: unknown;
  /**
   * Called before reading student data, once the request is valid and the user may read it, so a
   * request that fails anyway doesn't use up an approval. Throws to refuse the read.
   */
  approveStudentDataRead: () => Promise<void>;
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

  const { courseRole, courseInstanceRole } = dataset.access;
  if (courseRole && !hasRole(authzData, [courseRole])) {
    throw new HttpStatusError(
      403,
      `The instructor needs ${courseRole} access to the course for this, which they do not have. Tell them, and do not retry. A course Owner can grant it on the Staff page.`,
    );
  }

  const notes: string[] = [];
  let readableCourseInstanceIds: string[] | null = null;
  if (courseInstanceRole || dataset.usesReadableCourseInstanceIds) {
    // A course instance role limits rows to the course instances where the user has it. Other
    // datasets use the course instances where the user can view student data.
    const role = courseInstanceRole ?? 'Student Data Viewer';
    const courseInstances = await selectCourseInstancesWithStaffAccess({ course, authzData });
    const readable = courseInstances.filter((ci) => hasCourseInstanceRole(ci, role));
    const unreadable = courseInstances.filter((ci) => !hasCourseInstanceRole(ci, role));
    readableCourseInstanceIds = readable.map((ci) => ci.id);
    if (courseInstanceRole) {
      // A course with no course instances has no rows, so return none rather than a 403.
      if (readable.length === 0 && unreadable.length > 0) {
        throw new HttpStatusError(
          403,
          `The instructor needs ${role} access in at least one course instance for this, which they do not have. Tell them, and do not retry. A course Owner can grant it on the Staff page.`,
        );
      }
      if (unreadable.length > 0) {
        notes.push(
          `Only includes rows from course instances where the instructor has ${role} access: ${describeCourseInstances(readable)}. Not included: ${describeCourseInstances(unreadable)}.`,
        );
      }
    }
  }

  if (isStudentData(dataset)) await approveStudentDataRead();

  const { rawSqlQuery, params } = selectCourseDatasetRowsQuery(dataset.query, body.data, {
    readableCourseInstanceIds,
    onlyReadableCourseInstances: isStudentData(dataset),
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
    notes,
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
