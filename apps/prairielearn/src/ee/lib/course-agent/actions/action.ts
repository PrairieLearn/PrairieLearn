import { Temporal } from '@js-temporal/polyfill';
import { z } from 'zod';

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

/**
 * A request the action cannot carry out as asked. The course agent is shown the message, so it
 * says what is wrong and what would be accepted.
 */
export class CourseActionError extends Error {}

/** Whom an action runs for, and where. */
export interface CourseActionContext {
  course: Course;
  /** The conversation's owner, whom the action runs as; it is logged as theirs. */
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

/** What a run did, in one sentence. */
interface CourseActionOutcome {
  summary: string;
}

interface CourseActionDefinition<
  Schema extends z.ZodObject,
  Context extends CourseActionContext,
  Targets = undefined,
> {
  /** What the action does, in a sentence or two, for the course agent. */
  description: string;
  /** What this request does, in one plain sentence for the instructor's card, from the input alone. */
  describe: (input: z.infer<Schema>) => string;
  /** Every rule on the input that needs no lookup. */
  input: Schema;
  /**
   * Looks up what the action acts on, refusing with `CourseActionError` a target that does not
   * exist or that the instructor may not act on. It only reads, so it also runs when the request
   * is checked, before anyone is asked to approve it.
   */
  resolve?: (args: { ctx: Context; input: z.infer<Schema> }) => Promise<Targets>;
  /**
   * Carries the action out. Its caller holds a transaction, so throwing `CourseActionError`, or
   * anything else, leaves the course as it was; a run must only write to the database for that to
   * hold.
   */
  run: (args: {
    ctx: Context;
    input: z.infer<Schema>;
    targets: Targets;
  }) => Promise<CourseActionOutcome>;
}

export interface CourseAction {
  description: string;
  input: z.ZodObject;
  /** The card's sentence for this input, or null if the input does not parse. */
  describe: (input: unknown) => string | null;
  /**
   * Refuses, with `CourseActionError`, a request whose input does not parse, whose targets do not
   * exist, or whose instructor lacks the role, before anyone is asked to approve it.
   */
  check: (user: User, course_id: string, input: unknown) => Promise<void>;
  /** Checks the request again, then carries it out; the caller holds a transaction. */
  run: (user: User, course_id: string, input: unknown) => Promise<CourseActionOutcome>;
}

const NO_COURSE_ACCESS =
  'The instructor no longer has access to this course. Tell them, and do not retry.';

function missingRole(role: string, where: string) {
  return new CourseActionError(
    `The instructor needs ${role} access ${where} for this, which they do not have. Tell them, and do not retry. A course Owner can grant it on the Staff page.`,
  );
}

/** The first few of `items`, for a message. */
export function listSome(items: string[]) {
  return `${items.slice(0, 20).join(', ')}${items.length > 20 ? ', …' : ''}`;
}

/** `3 issues`, `1 issue`. */
export function count(n: number, noun: string) {
  return `${n} ${noun}${n === 1 ? '' : 's'}`;
}

function build<Schema extends z.ZodObject, Context extends CourseActionContext, Targets>(
  definition: CourseActionDefinition<Schema, Context, Targets>,
  /** Finds where the action runs, with the user's roles there, and refuses if they lack the role. */
  locate: (user: User, course_id: string, input: z.infer<Schema>) => Promise<Context>,
): CourseAction {
  const prepare = async (user: User, course_id: string, raw: unknown) => {
    const parsed = definition.input.safeParse(raw);
    // Zod's message says what is allowed, so the course agent can correct its request.
    if (!parsed.success) throw new CourseActionError(z.prettifyError(parsed.error));
    const ctx = await locate(user, course_id, parsed.data);
    const input = parsed.data;
    const targets = (await definition.resolve?.({ ctx, input })) as Targets;
    return { ctx, input, targets };
  };
  return {
    description: definition.description,
    input: definition.input,
    describe: (raw) => {
      const parsed = definition.input.safeParse(raw);
      return parsed.success ? definition.describe(parsed.data) : null;
    },
    check: async (user, course_id, raw) => {
      await prepare(user, course_id, raw);
    },
    run: async (user, course_id, raw) => await definition.run(await prepare(user, course_id, raw)),
  };
}

/** An action on the course itself, which needs `courseRole` or higher in the course. */
export function action<Schema extends z.ZodObject, Targets = undefined>({
  courseRole,
  ...definition
}: CourseActionDefinition<Schema, CourseActionContext, Targets> & {
  courseRole: CourseRole;
}): CourseAction {
  return build(definition, async (user, course_id) => {
    const owner = await buildCourseAgentOwnerAuthz({ user, course_id });
    if (!owner) throw new CourseActionError(NO_COURSE_ACCESS);
    if (!hasRole(owner.authz_data, [courseRole])) throw missingRole(courseRole, 'to the course');
    return { course: owner.course, user, authz_data: owner.authz_data };
  });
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
  { courseInstanceRole, courseRole }: CourseInstanceRoles,
): Promise<CourseInstanceActionContext> {
  const course_instance = await selectOptionalCourseInstanceByShortName({
    course: { id: course_id },
    shortName,
  });
  if (!course_instance) {
    throw new CourseActionError(
      `This course has no course instance named "${shortName}". Use a directory name from courseInstances/ in the course files.`,
    );
  }
  const owner = await buildCourseAgentOwnerAuthz({
    user,
    course_id,
    course_instance_id: course_instance.id,
  });
  if (!owner) throw new CourseActionError(NO_COURSE_ACCESS);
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
  Targets = undefined,
>({
  courseInstanceRole,
  courseRole,
  ...definition
}: CourseActionDefinition<Schema, CourseInstanceActionContext, Targets> &
  CourseInstanceRoles): CourseAction {
  return build(definition, (user, course_id, input) =>
    locateCourseInstance(
      user,
      course_id,
      CourseInstanceInputSchema.parse(input).course_instance_short_name,
      { courseInstanceRole, courseRole },
    ),
  );
}

/**
 * An action on one assessment, with the roles of `courseInstanceAction`. Its input includes
 * `ASSESSMENT_INPUT`.
 */
export function assessmentAction<
  Schema extends z.ZodObject<typeof ASSESSMENT_INPUT & z.ZodRawShape>,
  Targets = undefined,
>({
  courseInstanceRole,
  courseRole,
  ...definition
}: CourseActionDefinition<Schema, AssessmentActionContext, Targets> &
  CourseInstanceRoles): CourseAction {
  return build(definition, async (user, course_id, input) => {
    const { course_instance_short_name, assessment_tid } = AssessmentInputSchema.parse(input);
    const ctx = await locateCourseInstance(user, course_id, course_instance_short_name, {
      courseInstanceRole,
      courseRole,
    });
    const assessment = await selectOptionalAssessmentByTid({
      course_instance_id: ctx.course_instance.id,
      tid: assessment_tid,
    });
    if (!assessment) {
      throw new CourseActionError(
        `The course instance "${course_instance_short_name}" has no assessment named "${assessment_tid}". Use a directory name from its assessments/ directory.`,
      );
    }
    return { ...ctx, assessment };
  });
}
