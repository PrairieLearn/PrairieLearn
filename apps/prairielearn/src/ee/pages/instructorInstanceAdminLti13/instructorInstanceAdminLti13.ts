import { Router } from 'express';
import { z } from 'zod';

import * as error from '@prairielearn/error';
import { flash } from '@prairielearn/flash';
import { html } from '@prairielearn/html';
import { logger } from '@prairielearn/logger';
import { execute, loadSqlEquiv, queryRow, queryRows, queryScalar } from '@prairielearn/postgres';
import { parseRequestBody } from '@prairielearn/zod';

import { InsufficientCoursePermissionsCardPage } from '../../../components/InsufficientCoursePermissionsCard.js';
import { getCourseOwners } from '../../../lib/course.js';
import {
  AssessmentSchema,
  EnrollmentSchema,
  Lti13AssessmentSchema,
  Lti13CourseInstanceSchema,
  Lti13InstanceSchema,
} from '../../../lib/db-types.js';
import { runWithExclusiveEnrollmentBarrier } from '../../../lib/enrollment/barrier.js';
import { typedAsyncHandler } from '../../../lib/res-locals.js';
import { createServerJob } from '../../../lib/server-jobs.js';
import { getCanonicalHost } from '../../../lib/url.js';
import { createAuthzMiddleware } from '../../../middlewares/authzHelper.js';
import { insertAuditEvents } from '../../../models/audit-event.js';
import { insertAuditLog } from '../../../models/audit-log.js';
import { getLti13CourseDisplayName } from '../../lib/lti13-course-instance.js';
import {
  Lti13CombinedInstanceSchema,
  createAndLinkLineitem,
  getLineitems,
  queryAndLinkLineitem,
  syncLineitems,
  unlinkAssessment,
  updateLti13Scores,
} from '../../lib/lti13.js';

import {
  AssessmentRowSchema,
  InstructorInstanceAdminLti13,
  InstructorInstanceAdminLti13NoInstances,
  LineitemsInputs,
} from './instructorInstanceAdminLti13.html.js';

const sql = loadSqlEquiv(import.meta.url);
const router = Router({ mergeParams: true });

const DeleteLti13CourseInstanceBodySchema = z.object({
  // Defaults to 0 so that a page rendered before this field existed can only
  // remove a connection that has no pending invitations.
  confirmed_pending_invitation_count: z.coerce.number().int().nonnegative().default(0),
});

router.get(
  '/:unsafe_lti13_course_instance_id?',
  createAuthzMiddleware({
    oneOfPermissions: ['has_course_instance_permission_edit'],
    unauthorizedUsers: 'passthrough',
  }),
  typedAsyncHandler<'course-instance'>(async (req, res) => {
    if (!res.locals.authz_data.has_course_instance_permission_edit) {
      const courseOwners = await getCourseOwners(res.locals.course.id);
      res.status(403).send(
        InsufficientCoursePermissionsCardPage({
          resLocals: res.locals,
          navContext: {
            type: 'instructor',
            page: 'instance_admin',
            subPage: 'lms_connections',
          },
          courseOwners,
          pageTitle: 'LMS connections',
          requiredPermissions: 'Student Data Editor',
        }),
      );
      return;
    }

    const instances = await queryRows(
      sql.select_combined_lti13_instances,
      { course_instance_id: res.locals.course_instance.id },
      Lti13CombinedInstanceSchema,
    );

    if (instances.length === 0) {
      // See if we have configurations per institution
      const lti13_instances = await queryRows(
        sql.select_lti13_instances,
        { institution_id: res.locals.institution.id },
        Lti13InstanceSchema,
      );

      res.send(
        InstructorInstanceAdminLti13NoInstances({
          resLocals: res.locals,
          lti13_instances,
        }),
      );
      return;
    }

    // Handle the no parameter offered case, take the first one
    if (!req.params.unsafe_lti13_course_instance_id) {
      const lti13_course_instance_id = instances[0].lti13_course_instance.id;

      res.redirect(
        `/pl/course_instance/${res.locals.course_instance.id}/instructor/instance_admin/lti13_instance/${lti13_course_instance_id}`,
      );
      return;
    }

    const instance = instances.find(
      (i) => i.lti13_course_instance.id === req.params.unsafe_lti13_course_instance_id,
    );

    if (!instance) {
      throw error.make(404, 'LTI 1.3 instance not found.');
    }

    if ('lineitems' in req.query) {
      try {
        res.end(LineitemsInputs(await getLineitems(instance)));
      } catch (error: any) {
        res.end(html`<div class="alert alert-warning">${error.message}</div>`.toString());
        logger.error('LineitemsInputs error', error);
      }
      return;
    }

    const assessments = await queryRows(
      sql.select_assessments,
      {
        course_instance_id: res.locals.course_instance.id,
        assessments_group_by: res.locals.course_instance.assessments_group_by,
      },
      AssessmentRowSchema,
    );

    const lineitems = await queryRows(
      sql.select_lti13_assessments,
      { lti13_course_instance_id: instance.lti13_course_instance.id },
      Lti13AssessmentSchema,
    );

    const pendingInvitationCount = await queryScalar(
      sql.count_lti13_pending_enrollments,
      {
        course_instance_id: res.locals.course_instance.id,
        lti13_course_instance_id: instance.lti13_course_instance.id,
      },
      z.number(),
    );

    res.send(
      InstructorInstanceAdminLti13({
        resLocals: res.locals,
        instance,
        instances,
        assessments,
        lineitems,
        pendingInvitationCount,
      }),
    );
  }),
);

router.post(
  '/:unsafe_lti13_course_instance_id',
  typedAsyncHandler<'course-instance'>(async (req, res) => {
    if (!res.locals.authz_data.has_course_instance_permission_edit) {
      throw new error.HttpStatusError(403, 'Access denied (must be a student data editor)');
    }

    const instance = await queryRow(
      sql.select_combined_lti13_instance,
      {
        course_instance_id: res.locals.course_instance.id,
        lti13_course_instance_id: req.params.unsafe_lti13_course_instance_id,
      },
      Lti13CombinedInstanceSchema,
    );

    const serverJobOptions = {
      courseId: res.locals.course.id,
      courseInstanceId: res.locals.course_instance.id,
      userId: res.locals.user.id,
      authnUserId: res.locals.authn_user.id,
      type: 'lti13',
      description: 'Some LTI operation',
    };

    if (req.body.__action === 'delete_lti13_course_instance') {
      const body = parseRequestBody(req, DeleteLti13CourseInstanceBodySchema);

      // Pending invitations from this link have never been used, so they are
      // deleted with it. Rejected invitations are kept, so that a later sync
      // still knows the student said no. Enrollments that a student joined keep
      // their history. Both only lose the link. The exclusive barrier keeps a concurrent roster
      // operation or admission from adding a reference to the link meanwhile.
      const deleted = await runWithExclusiveEnrollmentBarrier(
        res.locals.course_instance.id,
        async () => {
          const params = {
            course_instance_id: res.locals.course_instance.id,
            lti13_course_instance_id: instance.lti13_course_instance.id,
          };

          // Never delete more invitations than the instructor agreed to.
          const pendingInvitationCount = await queryScalar(
            sql.count_lti13_pending_enrollments,
            params,
            z.number(),
          );
          if (pendingInvitationCount > body.confirmed_pending_invitation_count) return false;

          const deletedPendingEnrollments = await queryRows(
            sql.delete_lti13_pending_enrollments,
            params,
            EnrollmentSchema,
          );
          await insertAuditEvents(
            deletedPendingEnrollments.map((deletedEnrollment) => ({
              tableName: 'enrollments',
              action: 'delete',
              actionDetail: 'invitation_deleted',
              rowId: deletedEnrollment.id,
              oldRow: deletedEnrollment,
              newRow: null,
              subjectUserId: null,
              courseInstanceId: deletedEnrollment.course_instance_id,
              agentUserId: res.locals.user.id,
              agentAuthnUserId: res.locals.authn_user.id,
            })),
          );
          await execute(sql.clear_lti13_enrollment_links, params);
          const deleted_lti13_course_instance = await queryRow(
            sql.delete_lti13_course_instance,
            params,
            Lti13CourseInstanceSchema,
          );
          // oxlint-disable-next-line typescript/no-deprecated
          await insertAuditLog({
            authn_user_id: res.locals.authn_user.id,
            table_name: 'lti13_course_instances',
            action: 'delete',
            institution_id: res.locals.institution.id,
            course_id: res.locals.course.id,
            course_instance_id: deleted_lti13_course_instance.course_instance_id,
            row_id: deleted_lti13_course_instance.id,
            old_state: deleted_lti13_course_instance,
          });

          return true;
        },
      );

      if (!deleted) {
        flash(
          'warning',
          'The connection was not removed because its number of pending invitations has increased. Review the updated number and confirm again.',
        );
        return res.redirect(req.originalUrl);
      }

      // Redirect away so they don't get an error page
      res.redirect(
        `/pl/course_instance/${res.locals.course_instance.id}/instructor/instance_admin/assessments`,
      );
    } else if (req.body.__action === 'poll_lti13_assessments') {
      serverJobOptions.description = 'Synchronize assignment metadata from LMS';
      const serverJob = await createServerJob(serverJobOptions);

      serverJob.executeInBackground(async (job) => {
        await syncLineitems(instance, job);
      });
      return res.redirect(res.locals.urlPrefix + '/jobSequence/' + serverJob.jobSequenceId);
    } else if (req.body.__action === 'unlink_assessment') {
      await unlinkAssessment(instance.lti13_course_instance.id, req.body.unsafe_assessment_id);
      return res.redirect(req.originalUrl);
    } else if (req.body.__action === 'create_link_assessment') {
      serverJobOptions.description = 'create lineitem from PL assessment';
      const serverJob = await createServerJob(serverJobOptions);

      serverJob.executeInBackground(async (job) => {
        const assessment = await queryRow(
          sql.select_assessment_to_create,
          {
            unsafe_assessment_id: req.body.unsafe_assessment_id,
            course_instance_id: instance.lti13_course_instance.course_instance_id,
          },
          AssessmentSchema.extend({
            label: z.string(),
          }),
        );

        const assessment_metadata = {
          label: `${assessment.label}: ${assessment.title}`,
          id: assessment.id,
          url: `${getCanonicalHost(req)}/pl/course_instance/${assessment.course_instance_id}/assessment/${assessment.id}`,
        };

        await createAndLinkLineitem(instance, job, assessment_metadata);
      });
      return res.redirect(res.locals.urlPrefix + '/jobSequence/' + serverJob.jobSequenceId);
    } else if (req.body.__action === 'link_assessment') {
      await queryAndLinkLineitem(instance, req.body.lineitem_id, req.body.unsafe_assessment_id);
      return res.redirect(req.originalUrl);
    } else if (req.body.__action === 'bulk_unlink_assessments') {
      const group_id =
        res.locals.course_instance.assessments_group_by === 'Set'
          ? req.body.assessment_set_id || null
          : req.body.assessment_module_id || null;

      const lineitems = await queryRows(
        sql.delete_lti13_assessments,
        {
          lti13_course_instance_id: instance.lti13_course_instance.id,
          course_instance_id: instance.lti13_course_instance.course_instance_id,
          group_id,
          assessments_group_by: res.locals.course_instance.assessments_group_by,
        },
        Lti13AssessmentSchema,
      );

      flash(
        'success',
        `${lineitems.length} assessment${lineitems.length === 1 ? '' : 's'} unlinked.`,
      );
      return res.redirect(req.originalUrl);
    } else if (req.body.__action === 'bulk_create_assessments') {
      const group_id =
        res.locals.course_instance.assessments_group_by === 'Set'
          ? req.body.assessment_set_id || null
          : req.body.assessment_module_id || null;

      const assessments = await queryRows(
        sql.select_assessments_to_create,
        {
          course_instance_id: instance.lti13_course_instance.course_instance_id,
          lti13_course_instance_id: instance.lti13_course_instance.id,
          group_id,
          assessments_group_by: res.locals.course_instance.assessments_group_by,
        },
        AssessmentSchema.extend({
          label: z.string(),
        }),
      );

      if (assessments.length === 0) {
        flash('warning', 'No unlinked assessments to create');
        return res.redirect(req.originalUrl);
      }

      serverJobOptions.description = 'create lineitems from PL assessments';
      const serverJob = await createServerJob(serverJobOptions);

      serverJob.executeInBackground(async (job) => {
        for (const assessment of assessments) {
          const assessment_metadata = {
            label: `${assessment.label}: ${assessment.title}`,
            id: assessment.id,
            url: `${getCanonicalHost(req)}/pl/course_instance/${assessment.course_instance_id}/assessment/${assessment.id}`,
          };

          await createAndLinkLineitem(instance, job, assessment_metadata);
        }
      });
      return res.redirect(res.locals.urlPrefix + '/jobSequence/' + serverJob.jobSequenceId);
    } else if (
      req.body.__action === 'send_grades' ||
      req.body.__action === 'send_grades_all_lms_courses'
    ) {
      const sendToAllLmsCourses = req.body.__action === 'send_grades_all_lms_courses';

      const assessment = await queryRow(
        sql.select_assessment_in_course_instance,
        {
          unsafe_assessment_id: req.body.unsafe_assessment_id,
          course_instance_id: res.locals.course_instance.id,
        },
        AssessmentSchema,
      );

      const targetInstances = sendToAllLmsCourses
        ? await queryRows(
            sql.select_combined_lti13_instances_for_assessment,
            {
              course_instance_id: res.locals.course_instance.id,
              assessment_id: assessment.id,
            },
            Lti13CombinedInstanceSchema,
          )
        : [instance];

      serverJobOptions.description = sendToAllLmsCourses
        ? 'LTI 1.3 send assessment grades to all LMS courses'
        : 'LTI 1.3 send assessment grades to LMS';
      const serverJob = await createServerJob(serverJobOptions);

      serverJob.executeInBackground(async (job) => {
        let errorCount = 0;
        for (const targetInstance of targetInstances) {
          try {
            await updateLti13Scores({
              courseInstance: res.locals.course_instance,
              unsafe_assessment_id: assessment.id,
              instance: targetInstance,
              job,
            });

            await execute(sql.update_lti13_assessment_last_activity, {
              assessment_id: assessment.id,
              lti13_course_instance_id: targetInstance.lti13_course_instance.id,
            });
          } catch (err) {
            errorCount++;
            job.error(
              `Error sending grades to ${targetInstance.lti13_instance.name} course ` +
                `${getLti13CourseDisplayName(targetInstance.lti13_course_instance)}:\n` +
                error.formatErrorStack(err),
            );
          }
        }

        if (errorCount > 0) {
          job.fail(
            `Failed to send grades to ${errorCount} LMS course${errorCount === 1 ? '' : 's'}, ` +
              'see output for details',
          );
        }
      });
      return res.redirect(res.locals.urlPrefix + '/jobSequence/' + serverJob.jobSequenceId);
    } else {
      throw error.make(400, `Unknown action: ${req.body.__action}`);
    }
  }),
);

export default router;
