import { z } from 'zod';

import { CoursePageAuthzDataSchema, type Role, hasRole } from '../../../../lib/authz-data-lib.js';
import { constructCourseOrInstanceContext } from '../../../../lib/authz-data.js';
import type { Course, CourseInstance, User } from '../../../../lib/db-types.js';
import { idsEqual } from '../../../../lib/id.js';
import {
  selectCourseInstancesWithStaffAccess,
  selectOptionalCourseInstanceByShortName,
} from '../../../../models/course-instances.js';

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

/** What a run did, in one sentence. */
interface CourseActionOutcome {
  summary: string;
}

interface CourseActionDefinition<Schema extends z.ZodObject, Context extends CourseActionContext> {
  /** What the action does, in a sentence or two, for the course agent. */
  description: string;
  /**
   * The roles that allow the action, any one of which is enough, as PrairieLearn's model functions
   * take them. Match the PrairieLearn page that does the same thing.
   */
  requiredRole: Role[];
  /** Every rule on the input that needs no lookup, so a bad request is refused when the agent asks. */
  input: Schema;
  /**
   * Looks up what the action acts on, then carries it out. Its caller holds a transaction, so
   * throwing `CourseActionError`, or anything else, leaves the course as it was.
   */
  run: (args: { ctx: Context; input: z.infer<Schema> }) => Promise<CourseActionOutcome>;
}

export interface CourseAction {
  description: string;
  input: z.ZodObject;
  /**
   * Refuses, with `CourseActionError`, a request whose input does not parse or whose instructor
   * lacks the role, before anyone is asked to approve it.
   */
  check: (ctx: CourseActionContext, input: unknown) => Promise<void>;
  /** Checks the request again, then carries it out; the caller holds a transaction. */
  run: (ctx: CourseActionContext, input: unknown) => Promise<CourseActionOutcome>;
}

/** `3 issues`, `1 issue`. */
export function count(n: number, noun: string) {
  return `${n} ${noun}${n === 1 ? '' : 's'}`;
}

function build<Schema extends z.ZodObject, Context extends CourseActionContext>(
  definition: CourseActionDefinition<Schema, Context>,
  locate: (ctx: CourseActionContext, input: z.infer<Schema>) => Promise<Context>,
  /** Where the role is needed, to finish "The instructor needs Editor access …". */
  describeWhere: (ctx: Context) => string,
): CourseAction {
  const prepare = async (ctx: CourseActionContext, raw: unknown) => {
    const parsed = definition.input.safeParse(raw);
    // Zod's message says what is allowed, so the course agent can correct its request.
    if (!parsed.success) throw new CourseActionError(z.prettifyError(parsed.error));
    const located = await locate(ctx, parsed.data);
    if (!hasRole(located.authz_data, definition.requiredRole)) {
      throw new CourseActionError(
        `The instructor needs ${definition.requiredRole.join(' or ')} access ${describeWhere(located)} for this, which they do not have. Tell them, and do not retry. A course Owner can grant it on the Staff page.`,
      );
    }
    return { ctx: located, input: parsed.data };
  };
  return {
    description: definition.description,
    input: definition.input,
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
  return build(
    definition,
    async (ctx) => ctx,
    () => 'to the course',
  );
}

/** The input that says which course instance an action is in, named as the course files name it. */
export const COURSE_INSTANCE_INPUT = {
  course_instance_short_name: z
    .string()
    .min(1)
    .describe(
      "The course instance's directory name under courseInstances/ in the course files, which is course_instance_short_name in course data.",
    ),
};

// The input was validated against the action's own schema, which includes this.
const CourseInstanceInputSchema = z.object(COURSE_INSTANCE_INPUT);

/**
 * An action in one course instance. Its input includes `COURSE_INSTANCE_INPUT`, and its role is
 * checked against the instructor's access to student data there, which the course's own
 * permissions do not include. Course data reads check student data access the same way.
 */
export function courseInstanceAction<
  Schema extends z.ZodObject<typeof COURSE_INSTANCE_INPUT & z.ZodRawShape>,
>(definition: CourseActionDefinition<Schema, CourseInstanceActionContext>): CourseAction {
  const locate = async (ctx: CourseActionContext, input: z.infer<Schema>) => {
    const shortName = CourseInstanceInputSchema.parse(input).course_instance_short_name;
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
  };
  return build(
    definition,
    locate,
    (ctx) => `in the course instance "${ctx.course_instance.short_name}"`,
  );
}

/**
 * The context an action runs in for `user`, with their current roles in the course read from the
 * database, as a course page would build them without a browser session.
 */
export async function buildCourseActionContext(
  user: User,
  course_id: string,
): Promise<CourseActionContext> {
  // Administrator access never applies to the course agent.
  const is_administrator = false;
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
