import { Temporal } from '@js-temporal/polyfill';
import { z } from 'zod';

import {
  CoursePageAuthzDataSchema,
  type Role,
  hasRole,
  isCourseInstanceRole,
} from '../../../../lib/authz-data-lib.js';
import { constructCourseOrInstanceContext } from '../../../../lib/authz-data.js';
import type { Assessment, Course, CourseInstance, User } from '../../../../lib/db-types.js';
import { idsEqual } from '../../../../lib/id.js';
import { selectOptionalAssessmentByTid } from '../../../../models/assessment.js';
import {
  selectCourseInstancesWithStaffAccess,
  selectOptionalCourseInstanceByShortName,
} from '../../../../models/course-instances.js';
import { selectUserIsAdministrator } from '../../../../models/user.js';

/**
 * A request the action cannot carry out as asked. The course agent is shown the message, so it
 * says what is wrong and what would be accepted.
 */
export class CourseActionError extends Error {}

type CourseAuthzData = z.infer<typeof CoursePageAuthzDataSchema>;

/** Whom an action runs for, and where. */
export interface CourseActionContext {
  course: Course;
  /** The instructor the action runs as; it is logged as theirs. */
  user: User;
  /** Their permissions, as the course's pages get them. */
  authz_data: CourseAuthzData;
}

export interface CourseInstanceActionContext extends CourseActionContext {
  course_instance: CourseInstance;
  /** The course's permissions plus the instructor's access to student data in this course instance. */
  authz_data: CourseAuthzData & {
    has_course_instance_permission_view: boolean;
    has_course_instance_permission_edit: boolean;
  };
}

export interface AssessmentActionContext extends CourseInstanceActionContext {
  assessment: Assessment;
}

/** What a run did, in one sentence. */
export interface CourseActionOutcome {
  summary: string;
}

interface CourseActionDefinition<Schema extends z.ZodObject, Context extends CourseActionContext> {
  /** What the action does, in a sentence or two, for the course agent. */
  description: string;
  /** The instructor's card: one plain sentence built from the input alone, with no lookups. */
  describe: (input: z.infer<Schema>) => string;
  /**
   * The roles that allow the action, any one of which is enough, as PrairieLearn's model functions
   * take them. Match the PrairieLearn page that does the same thing.
   */
  requiredRole: Role[];
  input: Schema;
  /** Checks beyond `requiredRole`, run when the agent asks and again before the action runs. */
  authorize?: (args: { ctx: Context; input: z.infer<Schema> }) => Promise<void>;
  /**
   * Carries the action out. Its caller holds a transaction, so throwing `CourseActionError`, or
   * anything else, leaves the course as it was.
   */
  run: (args: { ctx: Context; input: z.infer<Schema> }) => Promise<CourseActionOutcome>;
}

export interface CourseAction {
  description: string;
  input: z.ZodObject;
  describe: (input: unknown) => string;
  /** Refuses, with `CourseActionError`, a request the instructor could not carry out. */
  check: (ctx: CourseActionContext, input: unknown) => Promise<void>;
  /** Checks the request again, then carries it out; the caller holds a transaction. */
  run: (ctx: CourseActionContext, input: unknown) => Promise<CourseActionOutcome>;
}

/** `3 issues`, `1 issue`. */
export function count(n: number, noun: string) {
  return `${n} ${noun}${n === 1 ? '' : 's'}`;
}

/** Refuses the action unless the instructor has one of `requiredRole`. */
export function requireRole(
  ctx: CourseActionContext | CourseInstanceActionContext,
  requiredRole: Role[],
) {
  if (hasRole(ctx.authz_data, requiredRole)) return;
  const where =
    requiredRole.some(isCourseInstanceRole) && 'course_instance' in ctx
      ? `in the course instance "${ctx.course_instance.short_name}"`
      : 'to the course';
  throw new CourseActionError(
    `The instructor needs ${requiredRole.join(' or ')} access ${where} for this, which they do not have. Tell them, and do not retry. A course Owner can grant it on the Staff page.`,
  );
}

function parseInput<Schema extends z.ZodObject>(schema: Schema, raw: unknown): z.infer<Schema> {
  const parsed = schema.safeParse(raw);
  // Zod's message says what is allowed, so the course agent can correct its request.
  if (!parsed.success) throw new CourseActionError(z.prettifyError(parsed.error));
  return parsed.data;
}

function build<Schema extends z.ZodObject, Context extends CourseActionContext>(
  definition: CourseActionDefinition<Schema, Context>,
  locate: (ctx: CourseActionContext, input: z.infer<Schema>) => Promise<Context>,
): CourseAction {
  const prepare = async (ctx: CourseActionContext, raw: unknown) => {
    const input = parseInput(definition.input, raw);
    const located = await locate(ctx, input);
    requireRole(located, definition.requiredRole);
    await definition.authorize?.({ ctx: located, input });
    return { ctx: located, input };
  };
  return {
    description: definition.description,
    input: definition.input,
    describe: (raw) => definition.describe(parseInput(definition.input, raw)),
    check: async (ctx, raw) => {
      await prepare(ctx, raw);
    },
    run: async (ctx, raw) => await definition.run(await prepare(ctx, raw)),
  };
}

/** An action on the course itself. */
export function action<Schema extends z.ZodObject>(
  definition: CourseActionDefinition<Schema, CourseActionContext>,
): CourseAction {
  return build(definition, async (ctx) => ctx);
}

/** The inputs that say where an action happens, named as the course files and course data name them. */
export const COURSE_INSTANCE_INPUT = {
  course_instance_short_name: z
    .string()
    .min(1)
    .describe(
      "The course instance's directory name under courseInstances/ in the course files, which is course_instance_short_name in course data.",
    ),
};
export const ASSESSMENT_INPUT = {
  ...COURSE_INSTANCE_INPUT,
  assessment_tid: z
    .string()
    .min(1)
    .describe(
      "The assessment's directory within its course instance's assessments/ directory, which is assessment_tid in course data.",
    ),
};

// Written out rather than reusing DatetimeLocalStringSchema, whose transforms the JSON Schema
// shown to the course agent cannot express.
export const LocalDateTimeSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/, 'Use the form YYYY-MM-DDTHH:MM.')
  .refine((value) => {
    try {
      Temporal.PlainDateTime.from(value, { overflow: 'reject' });
      return true;
    } catch {
      return false;
    }
  }, 'Use a real date and time.');

/** A `LocalDateTimeSchema` value as the card shows it, such as `May 20, 2025, 11:59 PM`. */
export function formatLocalDateTime(value: string) {
  return Temporal.PlainDateTime.from(value).toLocaleString('en-US', {
    dateStyle: 'medium',
    timeStyle: 'short',
  });
}

// The input was validated against the action's own schema, which includes these.
const CourseInstanceInputSchema = z.object(COURSE_INSTANCE_INPUT);
const AssessmentInputSchema = z.object(ASSESSMENT_INPUT);

/**
 * The course instance and the instructor's access to its student data, which the course's own
 * permissions do not include. Course data reads check student data access the same way.
 */
async function locateCourseInstance(
  ctx: CourseActionContext,
  shortName: string,
): Promise<CourseInstanceActionContext> {
  const course_instance = await selectOptionalCourseInstanceByShortName({
    course: ctx.course,
    shortName,
  });
  if (!course_instance) {
    throw new CourseActionError(
      `This course has no course instance named "${shortName}". Use a directory name from courseInstances/ in the course files.`,
    );
  }
  const staffAccess = (
    await selectCourseInstancesWithStaffAccess({ course: ctx.course, authzData: ctx.authz_data })
  ).find((ci) => idsEqual(ci.id, course_instance.id));
  return {
    ...ctx,
    course_instance,
    authz_data: {
      ...ctx.authz_data,
      has_course_instance_permission_view:
        staffAccess?.has_course_instance_permission_view ?? false,
      has_course_instance_permission_edit:
        staffAccess?.has_course_instance_permission_edit ?? false,
    },
  };
}

/** An action in one course instance. Its input includes `COURSE_INSTANCE_INPUT`. */
export function courseInstanceAction<
  Schema extends z.ZodObject<typeof COURSE_INSTANCE_INPUT & z.ZodRawShape>,
>(definition: CourseActionDefinition<Schema, CourseInstanceActionContext>): CourseAction {
  return build(definition, (ctx, input) =>
    locateCourseInstance(ctx, CourseInstanceInputSchema.parse(input).course_instance_short_name),
  );
}

/** An action on one assessment. Its input includes `ASSESSMENT_INPUT`. */
export function assessmentAction<
  Schema extends z.ZodObject<typeof ASSESSMENT_INPUT & z.ZodRawShape>,
>(definition: CourseActionDefinition<Schema, AssessmentActionContext>): CourseAction {
  return build(definition, async (ctx, input) => {
    const { course_instance_short_name, assessment_tid } = AssessmentInputSchema.parse(input);
    const located = await locateCourseInstance(ctx, course_instance_short_name);
    const assessment = await selectOptionalAssessmentByTid({
      course_instance_id: located.course_instance.id,
      tid: assessment_tid,
    });
    if (!assessment) {
      throw new CourseActionError(
        `The course instance "${course_instance_short_name}" has no assessment named "${assessment_tid}". Use a directory name from its assessments/ directory.`,
      );
    }
    return { ...located, assessment };
  });
}

/**
 * The context an action runs in for `user`, with their current roles in the course read from the
 * database, as a course page would build them without a browser session.
 */
export async function buildCourseActionContext(
  user: User,
  course_id: string,
): Promise<CourseActionContext> {
  const is_administrator = await selectUserIsAdministrator(user.id);
  const { authzData, course } = await constructCourseOrInstanceContext({
    user,
    course_id,
    course_instance_id: null,
    ip: null,
    req_date: new Date(),
    is_administrator,
    // There is no request, so no IP address to derive exam mode from.
    overrides: { mode: 'Public' },
  });
  if (!authzData) {
    throw new CourseActionError(
      'The instructor no longer has access to this course. Tell them, and do not retry.',
    );
  }
  // No one is emulated, so the authenticated and effective user are the same.
  return {
    course,
    user,
    authz_data: CoursePageAuthzDataSchema.parse({
      authn_user: user,
      authn_mode: authzData.mode,
      authn_is_administrator: is_administrator,
      authn_course_role: authzData.course_role,
      authn_has_course_permission_preview: authzData.has_course_permission_preview,
      authn_has_course_permission_view: authzData.has_course_permission_view,
      authn_has_course_permission_edit: authzData.has_course_permission_edit,
      authn_has_course_permission_own: authzData.has_course_permission_own,
      user,
      mode: authzData.mode,
      is_administrator,
      is_institution_administrator: authzData.is_institution_administrator,
      course_role: authzData.course_role,
      has_course_permission_preview: authzData.has_course_permission_preview,
      has_course_permission_view: authzData.has_course_permission_view,
      has_course_permission_edit: authzData.has_course_permission_edit,
      has_course_permission_own: authzData.has_course_permission_own,
    }),
  };
}
