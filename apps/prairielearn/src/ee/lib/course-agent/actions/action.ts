import { Temporal } from '@js-temporal/polyfill';
import { z } from 'zod';

import { type ActionPermissions, describeToolPermissions } from '@prairielearn/course-agent-types';
import { HttpStatusError } from '@prairielearn/error';

import {
  type CourseInstancePageAuthzData,
  CourseInstancePageAuthzDataSchema,
  type CourseRole,
  type InstructorCourseInstanceRole,
  type PageAuthzData,
  hasRole,
} from '../../../../lib/authz-data-lib.js';
import type { Assessment, Course, CourseInstance, User } from '../../../../lib/db-types.js';
import { selectOptionalAssessmentByTid } from '../../../../models/assessment.js';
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

export interface AssessmentActionContext extends CourseInstanceActionContext {
  assessment: Assessment;
}

/** What a successful run returns, in one sentence. */
interface CourseActionResponse {
  summary: string;
}

/** Hints for MCP clients deciding whether to prompt before running a write action. */
interface CourseActionAnnotations {
  destructiveHint: boolean;
  idempotentHint: boolean;
}

/**
 * Typed authoring definition passed to `courseAction`, `courseInstanceAction`, or
 * `assessmentAction`. `describe` and `run` receive validated `z.infer<Schema>` input and the
 * builder's scoped context.
 */
interface CourseActionDefinition<Schema extends z.ZodObject, Context extends CourseActionContext> {
  /** Short human-readable title shown by MCP clients. */
  title: string;
  /** What the action does, in a sentence or two, for the caller. */
  description: string;
  /** Safety/idempotency hints exposed as MCP tool annotations. */
  annotations: CourseActionAnnotations;
  /** What this request does, in one plain sentence for the instructor's card, from the input alone. */
  describe: (input: z.infer<Schema>) => string;
  /** Every rule on the input that needs no lookup. */
  input: Schema;
  /**
   * Carries the action out. Its caller holds a transaction, so throwing `HttpStatusError`, or
   * anything else, leaves the course as it was; a run must only write to the database for that to
   * hold.
   */
  run: (args: { ctx: Context; input: z.infer<Schema> }) => Promise<CourseActionResponse>;
}

/**
 * Type-erased runtime entry stored in `COURSE_AGENT_ACTIONS`. Accepts untrusted `unknown` input,
 * parses it against `input`, checks authorization, and dispatches to the underlying definition.
 */
export interface CourseAction {
  permissions: ActionPermissions;
  check: (user: User, course_id: string, input: unknown, administrator: boolean) => Promise<void>;
  title: string;
  description: string;
  annotations: CourseActionAnnotations;
  input: z.ZodObject;
  /** The card's sentence for this input, or null if the input does not parse. */
  describe: (input: unknown) => string | null;
  /** Validates input and permissions, then runs; the caller holds a transaction. */
  run: (
    user: User,
    course_id: string,
    input: unknown,
    administrator?: boolean,
  ) => Promise<CourseActionResponse>;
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

function build<Schema extends z.ZodObject, Context extends CourseActionContext>(
  permissions: ActionPermissions,
  definition: CourseActionDefinition<Schema, Context>,
  /** Finds where the action runs, with the user's roles there, and refuses if they lack the role. */
  locate: (
    user: User,
    course_id: string,
    input: z.infer<Schema>,
    administrator: boolean,
  ) => Promise<Context>,
): CourseAction {
  async function authorize(user: User, course_id: string, raw: unknown, administrator: boolean) {
    const parsed = definition.input.safeParse(raw);
    if (!parsed.success) throw new HttpStatusError(400, z.prettifyError(parsed.error));
    const ctx = await locate(user, course_id, parsed.data, administrator);
    return { ctx, input: parsed.data };
  }
  return {
    permissions,
    check: async (user, course_id, raw, administrator) => {
      await authorize(user, course_id, raw, administrator);
    },
    title: definition.title,
    description: describeToolPermissions(definition.description, permissions),
    annotations: definition.annotations,
    input: definition.input,
    describe: (raw) => {
      const parsed = definition.input.safeParse(raw);
      return parsed.success ? definition.describe(parsed.data) : null;
    },
    run: async (user, course_id, raw, administrator = false) => {
      return await definition.run(await authorize(user, course_id, raw, administrator));
    },
  };
}

/** An action on the course itself, which needs `courseRole` or higher in the course. */
export function courseAction<Schema extends z.ZodObject>({
  courseRole,
  ...definition
}: CourseActionDefinition<Schema, CourseActionContext> & {
  courseRole: CourseRole;
}): CourseAction {
  return build({ courseRole }, definition, async (user, course_id, _input, administrator) => {
    const owner = await buildCourseAgentOwnerAuthz({ user, course_id, administrator });
    if (!owner) throw new HttpStatusError(403, NO_COURSE_ACCESS);
    if (!hasRole(owner.authz_data, [courseRole])) throw missingRole(courseRole, 'to the course');
    return { course: owner.course, user, authz_data: owner.authz_data };
  });
}

/** The input that says which course instance an action is in, named as the course files name it. */
export const COURSE_INSTANCE_INPUT = {
  course_instance_short_name: z
    .string()
    .min(1)
    .describe("The course instance's short name (its directory name under courseInstances/)."),
};

export const ASSESSMENT_INPUT = {
  ...COURSE_INSTANCE_INPUT,
  assessment_tid: z
    .string()
    .min(1)
    .describe("The assessment's TID (its directory within its course instance's assessments/)."),
};

// Written out rather than reusing DatetimeLocalStringSchema, whose transforms the JSON Schema
// shown to the course agent cannot express.
export const LocalDateTimeSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:[0-5]\d)?$/, 'Use the form YYYY-MM-DDTHH:MM.')
  .refine((value) => {
    if (value.startsWith('0000-')) return false;
    try {
      Temporal.PlainDateTime.from(value, { overflow: 'reject' });
      return true;
    } catch {
      return false;
    }
  }, 'Use a real date and time.');

/** A `LocalDateTimeSchema` value as the card shows it, such as `May 20, 2025, 11:59 PM`. */
export function formatLocalDateTime(value: string) {
  const dt = Temporal.PlainDateTime.from(value);
  // Format via UTC so the host server's timezone/DST transitions never shift the civil time.
  return dt.toZonedDateTime('UTC').toLocaleString('en-US', {
    dateStyle: 'medium',
    timeStyle: dt.second === 0 ? 'short' : 'medium',
  });
}

interface CourseInstanceRoles {
  courseInstanceRole: InstructorCourseInstanceRole;
  /** A course role the action also needs, as some pages need both. */
  courseRole?: CourseRole;
}

/** The course instance, with the user's roles there; refused if they lack either role. */
async function locateCourseInstance(
  user: User,
  course_id: string,
  shortName: string,
  administrator: boolean,
  { courseInstanceRole, courseRole }: CourseInstanceRoles,
): Promise<CourseInstanceActionContext> {
  // Verify course access before looking up the course instance so callers without access
  // cannot probe instance short names.
  if (!(await buildCourseAgentOwnerAuthz({ user, course_id, administrator }))) {
    throw new HttpStatusError(403, NO_COURSE_ACCESS);
  }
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
    administrator,
  });
  if (!owner) throw new HttpStatusError(403, NO_COURSE_ACCESS);
  const authz_data = CourseInstancePageAuthzDataSchema.parse(owner.authz_data);
  if (!hasRole(authz_data, [courseInstanceRole])) {
    throw missingRole(courseInstanceRole, `in the course instance "${course_instance.short_name}"`);
  }
  if (courseRole && !hasRole(authz_data, [courseRole])) {
    throw missingRole(courseRole, 'to the course');
  }
  return { course: owner.course, course_instance, user, authz_data };
}

/**
 * An action in one course instance, which needs `courseInstanceRole` or higher there, and
 * `courseRole` or higher in the course if given. Its input includes `COURSE_INSTANCE_INPUT`.
 */
export function courseInstanceAction<
  Schema extends z.ZodObject<typeof COURSE_INSTANCE_INPUT & z.ZodRawShape>,
>({
  courseInstanceRole,
  courseRole,
  ...definition
}: CourseActionDefinition<Schema, CourseInstanceActionContext> &
  CourseInstanceRoles): CourseAction {
  return build(
    { courseRole, courseInstanceRole },
    definition,
    (user, course_id, input, administrator) =>
      locateCourseInstance(
        user,
        course_id,
        String(input.course_instance_short_name),
        administrator,
        {
          courseInstanceRole,
          courseRole,
        },
      ),
  );
}

/**
 * An action on one assessment, with the roles of `courseInstanceAction`. Its input includes
 * `ASSESSMENT_INPUT`.
 */
export function assessmentAction<
  Schema extends z.ZodObject<typeof ASSESSMENT_INPUT & z.ZodRawShape>,
>({
  courseInstanceRole,
  courseRole,
  ...definition
}: CourseActionDefinition<Schema, AssessmentActionContext> & CourseInstanceRoles): CourseAction {
  return build(
    { courseRole, courseInstanceRole },
    definition,
    async (user, course_id, input, administrator) => {
      const shortName = String(input.course_instance_short_name);
      const tid = String(input.assessment_tid);
      const ctx = await locateCourseInstance(user, course_id, shortName, administrator, {
        courseInstanceRole,
        courseRole,
      });
      const assessment = await selectOptionalAssessmentByTid({
        course_instance_id: ctx.course_instance.id,
        tid,
      });
      if (!assessment) {
        throw new HttpStatusError(
          404,
          `The course instance "${shortName}" has no assessment named "${tid}".`,
        );
      }
      return { ...ctx, assessment };
    },
  );
}
