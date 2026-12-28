import { Router } from 'express';
import asyncHandler from 'express-async-handler';

import { HttpStatusError } from '@prairielearn/error';
import { Hydrate } from '@prairielearn/react/server';
import { generatePrefixCsrfToken } from '@prairielearn/signed-token';

import { InsufficientCoursePermissionsCardPage } from '../../../components/InsufficientCoursePermissionsCard.js';
import { PageLayout } from '../../../components/PageLayout.js';
import { extractPageContext } from '../../../lib/client/page-context.js';
import {
  getCourseInstanceRosterSyncUrl,
  getCourseInstanceTrpcUrl,
} from '../../../lib/client/url.js';
import { config } from '../../../lib/config.js';
import { getCourseOwners } from '../../../lib/course.js';
import { features } from '../../../lib/features/index.js';
import { type ResLocalsForPage, typedAsyncHandler } from '../../../lib/res-locals.js';
import { createAuthzMiddleware } from '../../../middlewares/authzHelper.js';
import { getLti13CourseDisplayName } from '../../lib/lti13-course-instance.js';
import {
  makeRosterSyncPreview,
  selectRosterSyncChanges,
} from '../../lib/lti13-roster-sync-preview.js';
import { RosterSyncSnapshotSchema } from '../../lib/lti13-roster-sync-snapshot.js';
import {
  getRosterSyncIneligibility,
  isRosterSyncReviewExpired,
  selectLti13Links,
} from '../../lib/lti13-roster-sync.js';
import type { Lti13CombinedInstance } from '../../lib/lti13.js';
import { selectOptionalLti13RosterSyncOperation } from '../../models/lti13-roster-sync-operation.js';

import { RosterSyncReview } from './components/RosterSyncReview.js';
import { InstructorRosterSync } from './instructorRosterSync.html.js';

const router = Router();

const navContext = { type: 'instructor', page: 'students', subPage: 'overview' } as const;

function generateTrpcCsrfToken({
  authn_user,
  course_instance,
}: ResLocalsForPage<'course-instance'>): string {
  return generatePrefixCsrfToken(
    { url: getCourseInstanceTrpcUrl(course_instance.id), authn_user_id: authn_user.id },
    config.secretKey,
  );
}

function getLinkName({ lti13_course_instance, lti13_instance }: Lti13CombinedInstance): string {
  return `${lti13_instance.name}: ${getLti13CourseDisplayName(lti13_course_instance)}`;
}

router.use(
  createAuthzMiddleware({
    oneOfPermissions: ['has_course_instance_permission_edit'],
    unauthorizedUsers: 'passthrough',
  }),
  asyncHandler(async (req, res, next) => {
    if (!(await features.enabledFromLocals('lti13-roster-sync', res.locals))) {
      throw new HttpStatusError(403, 'Access denied (feature not available)');
    }
    const { authz_data, course, course_instance } = extractPageContext(res.locals, {
      pageType: 'courseInstance',
      accessType: 'instructor',
    });
    if (!authz_data.has_course_instance_permission_edit) {
      res.status(403).send(
        InsufficientCoursePermissionsCardPage({
          resLocals: res.locals,
          navContext,
          courseOwners: await getCourseOwners(course.id),
          pageTitle: 'Sync students from your LMS',
          requiredPermissions: 'Student Data Editor',
        }),
      );
      return;
    }
    if (!course_instance.modern_publishing) {
      throw new HttpStatusError(400, 'Modern publishing is not enabled for this course instance');
    }
    next();
  }),
);

router.get(
  '/',
  typedAsyncHandler<'course-instance'>(async (req, res) => {
    const { course_instance: courseInstance } = extractPageContext(res.locals, {
      pageType: 'courseInstance',
      accessType: 'instructor',
    });
    const links = await selectLti13Links(courseInstance.id);

    res.send(
      PageLayout({
        resLocals: res.locals,
        pageTitle: 'Sync students from your LMS',
        navContext,
        content: (
          <Hydrate>
            <InstructorRosterSync
              courseInstanceId={courseInstance.id}
              links={links.map((link) => ({
                id: link.lti13_course_instance.id,
                name: getLinkName(link),
                lastSyncedAt: link.lti13_course_instance.roster_last_synced_at,
                problem: getRosterSyncIneligibility(link)?.message ?? null,
              }))}
              timezone={courseInstance.display_timezone}
              trpcCsrfToken={generateTrpcCsrfToken(res.locals)}
            />
          </Hydrate>
        ),
      }),
    );
  }),
);

router.get(
  '/:operation_id(\\d+)',
  typedAsyncHandler<'course-instance'>(async (req, res) => {
    const { course_instance: courseInstance } = extractPageContext(res.locals, {
      pageType: 'courseInstance',
      accessType: 'instructor',
    });
    const operation = await selectOptionalLti13RosterSyncOperation({
      id: req.params.operation_id,
      course_instance_id: courseInstance.id,
    });
    const link = (await selectLti13Links(courseInstance.id)).find(
      (link) => link.lti13_course_instance.id === operation?.lti13_course_instance_id,
    );
    // Automatic syncs aren't reviewed.
    if (!operation?.created_by || !link) throw new HttpStatusError(404, 'Roster sync not found');

    const snapshot = RosterSyncSnapshotSchema.safeParse(operation);
    const canReview =
      operation.status === 'pending' && !isRosterSyncReviewExpired(operation) && snapshot.success;

    res.send(
      PageLayout({
        resLocals: res.locals,
        pageTitle: 'Review LMS roster',
        navContext,
        content: canReview ? (
          <Hydrate>
            <RosterSyncReview
              courseInstanceId={courseInstance.id}
              selfEnrollmentEnabled={courseInstance.self_enrollment_enabled}
              linkName={getLinkName(link)}
              fetchedAt={operation.created_at}
              timezone={courseInstance.display_timezone}
              operationId={operation.id}
              preview={makeRosterSyncPreview(
                await selectRosterSyncChanges({
                  course_instance_id: courseInstance.id,
                  instance: link,
                  snapshot: snapshot.data,
                }),
              )}
              trpcCsrfToken={generateTrpcCsrfToken(res.locals)}
            />
          </Hydrate>
        ) : (
          <div className="alert alert-info">
            {operation.status === 'applied'
              ? 'The changes from this roster have already been applied.'
              : 'This roster can no longer be reviewed.'}{' '}
            <a href={getCourseInstanceRosterSyncUrl(courseInstance.id)}>Fetch the roster again</a>
          </div>
        ),
      }),
    );
  }),
);

export default router;
