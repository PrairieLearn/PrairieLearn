import * as path from 'path';

import { Router } from 'express';
import asyncHandler from 'express-async-handler';
import z from 'zod';

import { HttpStatusError } from '@prairielearn/error';
import { Hydrate } from '@prairielearn/react/server';
import * as Sentry from '@prairielearn/sentry';
import { generatePrefixCsrfToken } from '@prairielearn/signed-token';
import { assertNever } from '@prairielearn/utils';
import { IdSchema, UniqueUidsFromStringSchema, parseRequestBody } from '@prairielearn/zod';

import { InsufficientCoursePermissionsCardPage } from '../../components/InsufficientCoursePermissionsCard.js';
import { PageLayout } from '../../components/PageLayout.js';
import { extractPageContext } from '../../lib/client/page-context.js';
import { StaffEnrollmentSchema, StaffStudentLabelSchema } from '../../lib/client/safe-db-types.js';
import { getSelfEnrollmentLinkUrl, getStudentCourseInstanceUrl } from '../../lib/client/url.js';
import { config } from '../../lib/config.js';
import { getCourseOwners } from '../../lib/course.js';
import { getOriginalHash } from '../../lib/editorUtil.js';
import { typedAsyncHandler } from '../../lib/res-locals.js';
import { createServerJob } from '../../lib/server-jobs.js';
import {
  type InviteCounts,
  parseStudentSyncCsv,
  processInvitations,
} from '../../lib/student-sync.js';
import { getCanonicalHost, getUrl } from '../../lib/url.js';
import { createAuthzMiddleware } from '../../middlewares/authzHelper.js';
import {
  deleteEnrollment,
  removeEnrollmentFromSync,
  selectOptionalEnrollmentByUid,
  selectUsersAndEnrollmentsForCourseInstance,
} from '../../models/enrollment.js';
import { selectStudentLabelsInCourseInstance } from '../../models/student-label.js';
import { MAX_STUDENT_LABELS_PER_COURSE_INSTANCE } from '../../schemas/infoCourseInstance.js';

import { InstructorStudents } from './instructorStudents.html.js';
import { StudentRowSchema, SyncCsvSchema } from './instructorStudents.shared.js';

const router = Router();

router.get(
  '/data.json',
  asyncHandler(async (req, res) => {
    const pageContext = extractPageContext(res.locals, {
      pageType: 'courseInstance',
      accessType: 'instructor',
    });
    if (!pageContext.authz_data.has_course_instance_permission_view) {
      throw new HttpStatusError(403, 'Access denied (must be a student data viewer)');
    }
    const { course_instance: courseInstance } = pageContext;
    const rows = await selectUsersAndEnrollmentsForCourseInstance(courseInstance);
    const students = rows.map((r) => StudentRowSchema.parse(r));
    res.json(students);
  }),
);

router.get(
  '/enrollment.json',
  asyncHandler(async (req, res) => {
    if (req.accepts('html')) {
      throw new HttpStatusError(406, 'Not Acceptable');
    }

    const pageContext = extractPageContext(res.locals, {
      pageType: 'courseInstance',
      accessType: 'instructor',
    });
    if (!pageContext.authz_data.has_course_instance_permission_view) {
      throw new HttpStatusError(403, 'Access denied (must be a student data viewer)');
    }
    const { course_instance: courseInstance } = pageContext;
    const { uid } = req.query;
    if (typeof uid !== 'string') {
      throw new HttpStatusError(400, 'UID must be a string');
    }
    const enrollment = await selectOptionalEnrollmentByUid({
      courseInstance,
      uid,
      requiredRole: ['Student Data Viewer'],
      authzData: res.locals.authz_data,
    });
    const staffEnrollment = StaffEnrollmentSchema.nullable().parse(enrollment);
    res.json(staffEnrollment);
  }),
);

const InviteUidsBodySchema = z.object({
  __action: z.literal('invite_uids'),
  uids: UniqueUidsFromStringSchema(1000),
  labelIds: z
    .array(IdSchema)
    .max(MAX_STUDENT_LABELS_PER_COURSE_INSTANCE)
    .default([])
    .transform((ids) => [...new Set(ids)]),
});

const SyncStudentsBodySchema = z.object({
  __action: z.literal('sync_students'),
  csv: SyncCsvSchema.optional(),
  toInvite: z.array(z.email()).max(5000),
  toCancelInvitation: z.array(z.email()).max(5000),
  toRemove: z.array(z.email()).max(5000),
});

const BodySchema = z.discriminatedUnion('__action', [InviteUidsBodySchema, SyncStudentsBodySchema]);

router.post(
  '/',
  typedAsyncHandler<'course-instance'>(async (req, res) => {
    if (req.accepts('html')) {
      throw new HttpStatusError(406, 'Not Acceptable');
    }

    const pageContext = extractPageContext(res.locals, {
      pageType: 'courseInstance',
      accessType: 'instructor',
    });
    if (!pageContext.authz_data.has_course_instance_permission_edit) {
      throw new HttpStatusError(403, 'Access denied (must be an instructor)');
    }

    const { course_instance: courseInstance, course, authz_data: authzData } = pageContext;
    const {
      authn_user: { id: authnUserId },
      user: { id: userId },
    } = authzData;

    if (!courseInstance.modern_publishing) {
      throw new HttpStatusError(400, 'Modern publishing is not enabled for this course instance');
    }

    const body = parseRequestBody(req, BodySchema);

    switch (body.__action) {
      case 'invite_uids': {
        const availableLabels = await selectStudentLabelsInCourseInstance(courseInstance);
        const labelsById = new Map(availableLabels.map((label) => [label.id, label]));
        const labels = body.labelIds.map((id) => {
          const label = labelsById.get(id);
          if (!label) {
            throw new HttpStatusError(
              400,
              'A selected label is no longer available. Refresh the page and select labels again.',
            );
          }
          return label;
        });
        const serverJob = await createServerJob({
          type: 'invite_students',
          description: 'Invite students to course instance',
          userId,
          authnUserId,
          courseId: course.id,
          courseInstanceId: courseInstance.id,
        });

        serverJob.executeInBackground(async (job) => {
          const counts: InviteCounts = {
            labeledExisting: 0,
            invited: 0,
            unblocked: 0,
            reenrolled: 0,
            skippedInstructor: 0,
            skippedAlreadyInvited: 0,
            skippedAlreadyJoined: 0,
            skippedAlreadyBlocked: 0,
            skippedAlreadyRemoved: 0,
            errors: 0,
          };

          await processInvitations({
            uids: body.uids,
            courseInstance,
            authzData,
            job,
            counts,
            skipBlocked: true,
            allowReenroll: false,
            labels,
          });

          job.info('\nSummary:');
          job.info(`  Successfully invited: ${counts.invited}`);
          const summaryLines: [number, string][] = [
            [counts.labeledExisting, 'Applied selected labels to existing students'],
            [counts.skippedAlreadyJoined, 'Skipped (already enrolled)'],
            [counts.skippedAlreadyInvited, 'Skipped (already invited)'],
            [counts.skippedAlreadyBlocked, 'Skipped (blocked)'],
            [counts.skippedAlreadyRemoved, 'Skipped (removed)'],
            [counts.skippedInstructor, 'Skipped (instructor)'],
            [counts.errors, 'Errors'],
          ];
          for (const [count, label] of summaryLines) {
            if (count > 0) {
              job.info(`  ${label}: ${count}`);
            }
          }
        });

        res.json({ job_sequence_id: serverJob.jobSequenceId });
        break;
      }
      case 'sync_students': {
        const { toInvite, toCancelInvitation, toRemove, csv } = body;
        const labels = csv ? await selectStudentLabelsInCourseInstance(courseInstance) : [];
        const labelsById = new Map(labels.map((label) => [label.id, label]));
        const updates = new Map(csv?.labelUpdates.map((update) => [update.uid, update]));
        if (csv) {
          const rows = await parseStudentSyncCsv(csv.text, labels);
          const actions = [...toInvite, ...toCancelInvitation, ...toRemove];
          if (
            new Set(actions).size !== actions.length ||
            updates.size !== csv.labelUpdates.length ||
            toInvite.some((uid) => !rows.has(uid)) ||
            [...toCancelInvitation, ...toRemove].some((uid) => rows.has(uid))
          ) {
            throw new HttpStatusError(
              400,
              'The selected changes do not match the CSV. Compare the student list again.',
            );
          }
          for (const update of updates.values()) {
            const desired = rows.get(update.uid);
            if (
              !desired?.every((id) => update.labelIds.includes(id)) ||
              new Set(update.labelIds).size !== desired.length ||
              (!toInvite.includes(update.uid) &&
                !['joined', 'invited'].includes(update.expected?.status ?? ''))
            ) {
              throw new HttpStatusError(
                400,
                'The selected label changes do not match the CSV. Compare the student list again.',
              );
            }
          }
          if (toInvite.some((uid) => rows.get(uid) !== undefined && !updates.has(uid))) {
            throw new HttpStatusError(
              400,
              'Include label changes for each selected invitation. Compare the student list again.',
            );
          }
        }

        const serverJob = await createServerJob({
          type: 'sync_students',
          description: 'Synchronize student list',
          userId,
          authnUserId,
          courseId: course.id,
          courseInstanceId: courseInstance.id,
        });

        serverJob.executeInBackground(async (job) => {
          const syncCounts: InviteCounts = {
            labeledExisting: 0,
            invited: 0,
            unblocked: 0,
            reenrolled: 0,
            skippedInstructor: 0,
            skippedAlreadyInvited: 0,
            skippedAlreadyJoined: 0,
            skippedAlreadyBlocked: 0,
            skippedAlreadyRemoved: 0,
            errors: 0,
          };
          let cancelled = 0;
          let cancelErrors = 0;
          let removed = 0;
          let removeErrors = 0;

          const syncUids = [...new Set([...toInvite, ...updates.keys()])];
          if (syncUids.length > 0) {
            job.info('Processing invitations...');
            await processInvitations({
              uids: syncUids,
              courseInstance,
              authzData,
              job,
              counts: syncCounts,
              skipBlocked: false,
              allowReenroll: true,
              actionDetail: 'invited_by_manual_sync',
              syncLabels: { updates, labelsById },
            });
          }

          if (toCancelInvitation.length > 0) {
            job.info('\nCancelling invitations...');
            for (const uid of toCancelInvitation) {
              try {
                const enrollment = await selectOptionalEnrollmentByUid({
                  courseInstance,
                  uid,
                  requiredRole: ['Student Data Viewer'],
                  authzData,
                });

                if (!enrollment) {
                  job.info(`${uid}: Skipped (no enrollment found)`);
                  continue;
                }
                if (!['invited', 'rejected'].includes(enrollment.status)) {
                  job.info(`${uid}: Skipped (not an invitation)`);
                  continue;
                }

                await deleteEnrollment({
                  enrollment,
                  actionDetail: 'invitation_deleted_by_manual_sync',
                  authzData,
                  requiredRole: ['Student Data Editor'],
                });
                job.info(`${uid}: Invitation cancelled`);
                cancelled++;
              } catch (error) {
                if (!(error instanceof HttpStatusError)) Sentry.captureException(error);
                const message = error instanceof Error ? error.message : 'Unknown error';
                job.error(`${uid}: Error - ${message}`);
                cancelErrors++;
              }
            }
          }

          if (toRemove.length > 0) {
            job.info('\nProcessing removals...');
            for (const uid of toRemove) {
              try {
                const enrollment = await selectOptionalEnrollmentByUid({
                  courseInstance,
                  uid,
                  requiredRole: ['Student Data Viewer'],
                  authzData,
                });

                if (!enrollment) {
                  job.info(`${uid}: Skipped (no enrollment found)`);
                  continue;
                }
                if (enrollment.status === 'removed') {
                  job.info(`${uid}: Skipped (already removed)`);
                  continue;
                }

                await removeEnrollmentFromSync({
                  enrollment,
                  authzData,
                  requiredRole: ['Student Data Editor'],
                });
                job.info(`${uid}: Removed`);
                removed++;
              } catch (error) {
                if (!(error instanceof HttpStatusError)) Sentry.captureException(error);
                const message = error instanceof Error ? error.message : 'Unknown error';
                job.error(`${uid}: Error - ${message}`);
                removeErrors++;
              }
            }
          }

          job.info('\nSummary:');
          job.info(`  Invited: ${syncCounts.invited}`);
          job.info(`  Invitations cancelled: ${cancelled}`);
          job.info(`  Removed: ${removed}`);
          const totalErrors = syncCounts.errors + cancelErrors + removeErrors;
          const syncSummaryLines: [number, string][] = [
            [syncCounts.labeledExisting, 'Labels updated'],
            [syncCounts.unblocked, 'Unblocked'],
            [syncCounts.reenrolled, 'Reenrolled'],
            [syncCounts.skippedAlreadyJoined, 'Skipped (already joined)'],
            [syncCounts.skippedAlreadyInvited, 'Skipped (already invited)'],
            [syncCounts.skippedInstructor, 'Skipped (instructor)'],
            [totalErrors, 'Errors'],
          ];
          for (const [count, label] of syncSummaryLines) {
            if (count > 0) {
              job.info(`  ${label}: ${count}`);
            }
          }
          if (totalErrors > 0) {
            job.fail(
              'Some students could not be synchronized. Review the errors above and compare the student list again.',
            );
          }
        });

        res.json({ job_sequence_id: serverJob.jobSequenceId });
        break;
      }
      default: {
        assertNever(body);
      }
    }
  }),
);

router.get(
  '/',
  createAuthzMiddleware({
    oneOfPermissions: ['has_course_instance_permission_view'],
    unauthorizedUsers: 'passthrough',
  }),
  asyncHandler(async (req, res) => {
    const pageContext = extractPageContext(res.locals, {
      pageType: 'courseInstance',
      accessType: 'instructor',
    });
    const {
      authz_data,
      __csrf_token: csrfToken,
      course_instance: courseInstance,
      course,
    } = pageContext;

    const search = getUrl(req).search;

    if (!authz_data.has_course_instance_permission_view) {
      const courseOwners = await getCourseOwners(course.id);
      res.status(403).send(
        InsufficientCoursePermissionsCardPage({
          resLocals: res.locals,
          navContext: {
            type: 'instructor',
            page: 'students',
            subPage: 'overview',
          },
          courseOwners,
          pageTitle: 'Students',
          requiredPermissions: 'Student Data Viewer',
        }),
      );
      return;
    }

    const allRows = await selectUsersAndEnrollmentsForCourseInstance(courseInstance);
    const students = allRows.map((r) => StudentRowSchema.parse(r));
    const studentLabels = await selectStudentLabelsInCourseInstance(courseInstance);

    const host = getCanonicalHost(req);
    const selfEnrollLink = new URL(
      courseInstance.self_enrollment_use_enrollment_code
        ? getSelfEnrollmentLinkUrl({
            courseInstanceId: courseInstance.id,
            enrollmentCode: courseInstance.enrollment_code,
          })
        : getStudentCourseInstanceUrl(courseInstance.id),
      host,
    ).href;

    const trpcUrl = `/pl/course_instance/${courseInstance.id}/instructor/trpc`;
    const trpcCsrfToken = generatePrefixCsrfToken(
      { url: trpcUrl, authn_user_id: res.locals.authn_user.id },
      config.secretKey,
    );
    const origHash = await getOriginalHash(
      path.join(
        course.path,
        'courseInstances',
        courseInstance.short_name,
        'infoCourseInstance.json',
      ),
    );

    res.send(
      PageLayout({
        resLocals: res.locals,
        pageTitle: 'Students',
        navContext: {
          type: 'instructor',
          page: 'students',
          subPage: 'overview',
        },
        options: {
          fullWidth: true,
          fullHeight: true,
        },
        content: (
          <Hydrate fullHeight>
            <InstructorStudents
              authzData={authz_data}
              students={students}
              studentLabels={z.array(StaffStudentLabelSchema).parse(studentLabels)}
              search={search}
              timezone={course.display_timezone}
              courseInstance={courseInstance}
              course={course}
              csrfToken={csrfToken}
              selfEnrollLink={selfEnrollLink}
              trpcCsrfToken={trpcCsrfToken}
              origHash={origHash}
            />
          </Hydrate>
        ),
      }),
    );
  }),
);

export default router;
