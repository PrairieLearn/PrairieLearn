import { z } from 'zod';

import { HttpStatusError } from '@prairielearn/error';

import {
  type CourseInstancePageAuthzData,
  CourseInstancePageAuthzDataSchema,
  type CourseRole,
  type InstructorCourseInstanceRole,
  type PageAuthzData,
  hasRole,
} from '../../../../lib/authz-data-lib.js';
import type { Course, CourseInstance, User } from '../../../../lib/db-types.js';
import { selectOptionalCourseInstanceByShortName } from '../../../../models/course-instances.js';
import { buildCourseAgentOwnerAuthz } from '../access.js';

/** Whom an action runs for, and where. */
export interface CourseActionContext {
  course: Course;
  /** The user the action runs as; audit logs attribute the change to them. */
  user: User;
  /** Their permissions, as the course's pages get them. */
  authz_data: PageAuthzData;
}

export interface CourseInstanceActionContext extends CourseActionContext {
  course_instance: CourseInstance;
  /** Their permissions, as the course instance's pages get them. */
  authz_data: CourseInstancePageAuthzData;
}

/** What a successful run returns, in one sentence. */
interface CourseActionResponse {
  summary: string;
}

export interface CourseAction {
  description: string;
  input: z.ZodObject;
  /** Validates input and permissions, then runs; the caller holds a transaction. */
  run: (user: User, course_id: string, input: unknown) => Promise<CourseActionResponse>;
}

const NO_COURSE_ACCESS = 'You do not have access to this course.';

function missingRole(role: string, where: string) {
  return new HttpStatusError(403, `This action requires ${role} access ${where}.`);
}

/** The first few of `items`, for a message. */
export function listSome(items: string[]) {
  return `${items.slice(0, 20).join(', ')}${items.length > 20 ? ', …' : ''}`;
}

/** `3 issues`, `1 issue`. */
export function count(n: number, noun: string) {
  return `${n} ${noun}${n === 1 ? '' : 's'}`;
}

/** Deduplicates positive integer IDs in Postgres's canonical decimal form (stripping leading zeros). */
export function canonicalIds(ids: string[]) {
  return [...new Set(ids.map((id) => BigInt(id).toString()))];
}

function parseInput<Schema extends z.ZodObject>(schema: Schema, raw: unknown): z.infer<Schema> {
  const parsed = schema.safeParse(raw);
  // Zod's message says what is allowed, so the caller can correct its request.
  if (!parsed.success) throw new HttpStatusError(400, z.prettifyError(parsed.error));
  return parsed.data;
}

/** An action on the course itself, which needs `courseRole` or higher in the course. */
export function action<Schema extends z.ZodObject>({
  description,
  courseRole,
  input: schema,
  run,
}: {
  description: string;
  courseRole: CourseRole;
  input: Schema;
  run: (args: {
    ctx: CourseActionContext;
    input: z.infer<Schema>;
  }) => Promise<CourseActionResponse>;
}): CourseAction {
  return {
    description,
    input: schema,
    run: async (user, course_id, raw) => {
      const input = parseInput(schema, raw);
      const owner = await buildCourseAgentOwnerAuthz({ user, course_id });
      if (!owner) throw new HttpStatusError(403, NO_COURSE_ACCESS);
      if (!hasRole(owner.authz_data, [courseRole])) throw missingRole(courseRole, 'to the course');
      return await run({
        ctx: { course: owner.course, user, authz_data: owner.authz_data },
        input,
      });
    },
  };
}

/** The input that says which course instance an action is in, named as the course files name it. */
export const COURSE_INSTANCE_INPUT = {
  course_instance_short_name: z
    .string()
    .min(1)
    .describe("The course instance's short name (its directory name under courseInstances/)."),
};

/**
 * An action in one course instance, which needs `courseInstanceRole` or higher there. Its input
 * includes `COURSE_INSTANCE_INPUT`.
 */
export function courseInstanceAction<
  Schema extends z.ZodObject<typeof COURSE_INSTANCE_INPUT & z.ZodRawShape>,
>({
  description,
  courseInstanceRole,
  input: schema,
  run,
}: {
  description: string;
  courseInstanceRole: InstructorCourseInstanceRole;
  input: Schema;
  run: (args: {
    ctx: CourseInstanceActionContext;
    input: z.infer<Schema>;
  }) => Promise<CourseActionResponse>;
}): CourseAction {
  return {
    description,
    input: schema,
    run: async (user, course_id, raw) => {
      const input = parseInput(schema, raw);
      // Verify course access before looking up the course instance so callers without access
      // cannot probe instance short names.
      if (!(await buildCourseAgentOwnerAuthz({ user, course_id }))) {
        throw new HttpStatusError(403, NO_COURSE_ACCESS);
      }
      const shortName = String(input.course_instance_short_name);
      const course_instance = await selectOptionalCourseInstanceByShortName({
        course: { id: course_id },
        shortName,
      });
      if (!course_instance) {
        throw new HttpStatusError(404, `This course has no course instance named "${shortName}".`);
      }
      const owner = await buildCourseAgentOwnerAuthz({
        user,
        course_id,
        course_instance_id: course_instance.id,
      });
      if (!owner) throw new HttpStatusError(403, NO_COURSE_ACCESS);
      const authz_data = CourseInstancePageAuthzDataSchema.parse(owner.authz_data);
      if (!hasRole(authz_data, [courseInstanceRole])) {
        throw missingRole(
          courseInstanceRole,
          `in the course instance "${course_instance.short_name}"`,
        );
      }
      return await run({ ctx: { course: owner.course, course_instance, user, authz_data }, input });
    },
  };
}
