import type { CourseInstancePageAuthzData } from '../../../lib/authz-data-lib.js';
import {
  type Course,
  type CourseInstance,
  CourseInstanceSchema,
  type Institution,
  InstitutionSchema,
  type Question,
  type User,
} from '../../../lib/db-types.js';
import { features } from '../../../lib/features/index.js';
import {
  getPlanGrantsForPartialContexts,
  getPlanNamesFromPlanGrants,
  getRequiredPlansForCourseInstance,
  planGrantsMatchFeatures,
} from '../../lib/billing/plans.js';

import { type PlanFeatureName, planGrantsMatchPlanFeatures } from './plans-types.js';

type ResLocals = Record<string, any>;

type AuthenticatedCourseRoles = Pick<
  CourseInstancePageAuthzData,
  'authn_course_role' | 'authn_course_instance_role'
>;

function userHasRole(authz_data: AuthenticatedCourseRoles) {
  // We won't check plan grants if the user has a specific role in the course
  // or course instance. We always grant instructor-like users access to all
  // features.
  //
  // Note that we specifically check the authenticated user's roles, not their
  // effective roles. This allows instructors to use "Student view" (as well
  // as "Student view without access restrictions") even when plan grant
  // requirements are in effect. Otherwise, we'd potentially be prompting the
  // instructor to pay.
  //
  // This function should always be run after the `authzCourseOrInstance`
  // middleware, which will have taken into account the effective user
  // and any overridden roles.
  return (
    authz_data.authn_course_role !== 'None' || authz_data.authn_course_instance_role !== 'None'
  );
}

export async function checkPlanGrantsForLocals(locals: ResLocals) {
  const institution = InstitutionSchema.parse(locals.institution);
  const courseInstance = CourseInstanceSchema.parse(locals.course_instance);

  return await checkPlanGrants({
    institution,
    courseInstance,
    authzData: locals.authz_data,
  });
}

export async function checkPlanGrants({
  institution,
  courseInstance,
  authzData,
}: {
  institution: Institution;
  courseInstance: CourseInstance;
  authzData: any;
}): Promise<boolean> {
  if (userHasRole(authzData)) {
    return true;
  }

  const requiredPlans = await getRequiredPlansForCourseInstance(courseInstance.id);

  if (requiredPlans.length === 0) {
    // If there aren't any required plans, no need to check plan grants!
    return true;
  }

  // We use `getPlanGrantsForContextRecursive` to get all plan grants that apply
  // to the institution, *or* the course instance, *or* a user within a course instance,
  // *or* the user directly.
  const planGrants = await getPlanGrantsForPartialContexts({
    institution_id: institution.id,
    course_instance_id: courseInstance.id,
    user_id: authzData.user.id,
  });
  const planGrantNames = getPlanNamesFromPlanGrants(planGrants);

  return planGrantsMatchPlanFeatures(planGrantNames, requiredPlans);
}

export async function checkPlanGrantsForQuestion(
  locals: {
    authz_data: AuthenticatedCourseRoles;
    institution: Pick<Institution, 'id'>;
    course: Pick<Course, 'id'>;
    course_instance: Pick<CourseInstance, 'id'>;
    authn_user: Pick<User, 'id'>;
    user: Pick<User, 'id'>;
  },
  question: Pick<Question, 'external_grading_image' | 'workspace_image'>,
) {
  if (userHasRole(locals.authz_data)) {
    return true;
  }

  const requiredFeatures: PlanFeatureName[] = [];
  if (question.external_grading_image != null) {
    requiredFeatures.push('external-grading');
  }
  if (question.workspace_image != null) {
    requiredFeatures.push('workspaces');
  }

  // If there aren't any features to check, don't even bother hitting the database.
  if (requiredFeatures.length === 0) {
    return true;
  }

  // For the time being, put this behind a feature flag so that we can land
  // this change before we've created plan grants for all existing institutions.
  const shouldCheck = await features.enabledFromLocals('enforce-plan-grants-for-questions', locals);
  if (!shouldCheck) {
    return true;
  }

  const planGrants = await getPlanGrantsForPartialContexts({
    institution_id: locals.institution.id,
    course_instance_id: locals.course_instance.id,
    user_id: locals.user.id,
  });

  return planGrantsMatchFeatures(planGrants, requiredFeatures);
}
