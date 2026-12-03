import { z } from 'zod';

import { CoursePageAuthzDataSchema, type Role, hasRole } from '../../../../lib/authz-data-lib.js';
import { constructCourseOrInstanceContext } from '../../../../lib/authz-data.js';
import type { Course, User } from '../../../../lib/db-types.js';

/**
 * A request the action cannot carry out as asked. The course agent is shown the message, so it
 * says what is wrong and what would be accepted.
 */
export class CourseActionError extends Error {}

/** Whom an action runs for, and where. */
export interface CourseActionContext {
  course: Course;
  /** The instructor the action runs as; it is logged as theirs. */
  user: User;
  /** Their permissions, as the course's pages get them. */
  authz_data: z.infer<typeof CoursePageAuthzDataSchema>;
}

/** What a run did, in one sentence. */
interface CourseActionOutcome {
  summary: string;
}

interface CourseActionDefinition<Schema extends z.ZodObject> {
  /** What the action does, in a sentence or two, for the course agent. */
  description: string;
  /**
   * The course roles that allow the action, any one of which is enough, as PrairieLearn's model
   * functions take them. Match the PrairieLearn page that does the same thing.
   */
  requiredRole: Role[];
  /** Every rule on the input that needs no lookup, so a bad request is refused when the agent asks. */
  input: Schema;
  /**
   * Looks up what the action acts on, then carries it out. Its caller holds a transaction, so
   * throwing `CourseActionError`, or anything else, leaves the course as it was.
   */
  run: (args: { ctx: CourseActionContext; input: z.infer<Schema> }) => Promise<CourseActionOutcome>;
}

export interface CourseAction {
  description: string;
  input: z.ZodObject;
  /**
   * Refuses, with `CourseActionError`, a request whose input does not parse or whose instructor
   * lacks the role, before anyone is asked to approve it.
   */
  check: (ctx: CourseActionContext, input: unknown) => void;
  /** Checks the request again, then carries it out; the caller holds a transaction. */
  run: (ctx: CourseActionContext, input: unknown) => Promise<CourseActionOutcome>;
}

/** Defines an action on the course. */
export function action<Schema extends z.ZodObject>(
  definition: CourseActionDefinition<Schema>,
): CourseAction {
  const prepare = (ctx: CourseActionContext, raw: unknown) => {
    const parsed = definition.input.safeParse(raw);
    // Zod's message says what is allowed, so the course agent can correct its request.
    if (!parsed.success) throw new CourseActionError(z.prettifyError(parsed.error));
    if (!hasRole(ctx.authz_data, definition.requiredRole)) {
      throw new CourseActionError(
        `The instructor needs ${definition.requiredRole.join(' or ')} access to the course for this, which they do not have. Tell them, and do not retry. A course Owner can grant it on the Staff page.`,
      );
    }
    return parsed.data;
  };
  return {
    description: definition.description,
    input: definition.input,
    check: (ctx, raw) => {
      prepare(ctx, raw);
    },
    run: async (ctx, raw) => await definition.run({ ctx, input: prepare(ctx, raw) }),
  };
}

/**
 * The context an action runs in for `user`, with their current roles in the course read from the
 * database, as a course page would build them without a browser session.
 */
export async function buildCourseActionContext(
  user: User,
  course_id: string,
): Promise<CourseActionContext> {
  // Administrator access never applies to the course agent, so an action can do only what the
  // user's own course roles allow.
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
