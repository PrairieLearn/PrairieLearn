import { CsvError } from 'csv-parse';
import { z } from 'zod';

import { HttpStatusError } from '@prairielearn/error';
import { callScalar, runInTransactionAsync } from '@prairielearn/postgres';
import * as Sentry from '@prairielearn/sentry';

import {
  inviteStudentByUid,
  reenrollEnrollmentFromSync,
  selectOptionalEnrollmentByUid,
} from '../models/enrollment.js';
import {
  addLabelToEnrollment,
  removeLabelFromEnrollment,
  selectStudentLabelsForEnrollment,
} from '../models/student-label.js';
import { selectOptionalUserByUid } from '../models/user.js';
import type { SyncLabelUpdate } from '../pages/instructorStudents/instructorStudents.shared.js';

import type { AuthzDataWithEffectiveUser } from './authz-data-lib.js';
import { createCsvParser } from './csv.js';
import type { CourseInstance, EnumEnrollmentStatus, StudentLabel } from './db-types.js';
import { runWithSharedEnrollmentBarrier } from './enrollment/barrier.js';
import { lockEnrollments } from './enrollment/lock.js';
import type { ServerJobLogger } from './server-jobs.js';

export async function parseStudentSyncCsv(
  text: string,
  labels: Pick<StudentLabel, 'id' | 'name'>[],
) {
  const labelsByName = new Map(labels.map((label) => [label.name, label.id]));
  const rows = new Map<string, string[] | undefined>();
  let headers: string[] | undefined;
  const parser = createCsvParser(text, {
    columns: false,
    cast: false,
    info: true,
    relaxColumnCount: false,
  });
  try {
    for await (const record of parser) {
      const { record: row, info } = z
        .object({
          record: z.array(z.string()),
          info: z.object({ lines: z.number() }),
        })
        .parse(record);
      if (!headers) {
        headers = row.map((header) => header.trim().toLowerCase());
        if (
          !headers.includes('uid') ||
          new Set(headers).size !== headers.length ||
          headers.some((header) => header !== 'uid' && header !== 'labels')
        ) {
          throw new HttpStatusError(
            400,
            'Use a uid header and an optional labels header, with no duplicate or extra columns. Separate label names with semicolons in the labels cell.',
          );
        }
        continue;
      }
      const uid = row[headers.indexOf('uid')].trim();
      if (!z.email().safeParse(uid).success) {
        throw new HttpStatusError(
          400,
          `Row ending on line ${info.lines}: enter a valid student UID (email address).`,
        );
      }
      if (rows.has(uid)) {
        throw new HttpStatusError(
          400,
          `Row ending on line ${info.lines}: ${uid} appears more than once. Keep one row per student.`,
        );
      }
      const labelsIndex = headers.indexOf('labels');
      if (labelsIndex === -1) {
        rows.set(uid, undefined);
      } else {
        const names = row[labelsIndex]
          .split(';')
          .map((name) => name.trim())
          .filter(Boolean);
        const labelIds = names.map((name) => {
          const id = labelsByName.get(name);
          if (!id) {
            throw new HttpStatusError(
              400,
              `Row ending on line ${info.lines}: ${uid}: unknown label "${name}". Use an existing label name exactly as shown in this course instance.`,
            );
          }
          return id;
        });
        rows.set(uid, [...new Set(labelIds)]);
      }
      if (rows.size > 5000) {
        throw new HttpStatusError(400, 'Cannot synchronize more than 5,000 students at a time.');
      }
    }
  } catch (error) {
    if (error instanceof CsvError) {
      throw new HttpStatusError(
        400,
        `Invalid CSV near line ${String(error.lines)}. Check the number of columns and quote cells containing commas or quotation marks.`,
        { cause: error },
      );
    }
    throw error;
  }
  if (rows.size === 0) {
    throw new HttpStatusError(400, 'Include at least one student below the CSV header.');
  }
  return rows;
}

export async function applyStudentSyncLabels({
  update,
  courseInstance,
  labelsById,
  authzData,
}: {
  update: SyncLabelUpdate;
  courseInstance: CourseInstance;
  labelsById: Map<string, StudentLabel>;
  authzData: AuthzDataWithEffectiveUser;
}): Promise<EnumEnrollmentStatus | null> {
  // Match enrollment writers' barrier/row-lock order; keep the preview check and all mutations atomic.
  return await runWithSharedEnrollmentBarrier(courseInstance.id, async () => {
    if (update.expected) await lockEnrollments([update.expected.enrollmentId]);
    let enrollment = await selectOptionalEnrollmentByUid({
      uid: update.uid,
      courseInstance,
      authzData,
      requiredRole: ['Student Data Editor'],
    });
    const currentLabels = enrollment ? await selectStudentLabelsForEnrollment(enrollment) : [];
    const currentIds = new Set(currentLabels.map((label) => label.id));
    if (
      enrollment?.id !== update.expected?.enrollmentId ||
      enrollment?.status !== update.expected?.status ||
      currentIds.size !== (update.expected?.labelIds.length ?? 0) ||
      !(update.expected?.labelIds ?? []).every((id) => currentIds.has(id))
    ) {
      throw new HttpStatusError(
        409,
        'This student’s enrollment or labels changed after the preview. Compare the student list again.',
      );
    }
    const previousStatus = enrollment?.status ?? null;
    if (enrollment && ['blocked', 'removed'].includes(enrollment.status)) {
      enrollment = await reenrollEnrollmentFromSync({
        enrollment,
        authzData,
        requiredRole: ['Student Data Editor'],
      });
    } else if (!enrollment || !['invited', 'joined'].includes(enrollment.status)) {
      enrollment = await inviteStudentByUid({
        uid: update.uid,
        courseInstance,
        authzData,
        requiredRole: ['Student Data Editor'],
        actionDetail: 'invited_by_manual_sync',
      });
    }
    const desiredIds = new Set(update.labelIds);
    for (const label of currentLabels) {
      if (!desiredIds.has(label.id)) {
        await removeLabelFromEnrollment({ enrollment, label, authzData });
      }
    }
    for (const id of desiredIds) {
      const label = labelsById.get(id);
      if (!label) {
        throw new HttpStatusError(
          400,
          'A selected label is no longer available. Compare the student list again.',
        );
      }
      if (!currentIds.has(id)) await addLabelToEnrollment({ enrollment, label, authzData });
    }
    return previousStatus;
  });
}

export interface InviteCounts {
  labeledExisting: number;
  invited: number;
  unblocked: number;
  reenrolled: number;
  skippedInstructor: number;
  skippedAlreadyInvited: number;
  skippedAlreadyJoined: number;
  skippedAlreadyBlocked: number;
  skippedAlreadyRemoved: number;
  errors: number;
}

export async function processInvitations({
  uids,
  courseInstance,
  authzData,
  job,
  counts,
  skipBlocked,
  allowReenroll,
  actionDetail = 'invited',
  labels = [],
  syncLabels,
}: {
  uids: string[];
  courseInstance: CourseInstance;
  authzData: AuthzDataWithEffectiveUser;
  job: ServerJobLogger;
  counts: InviteCounts;
  /**
   * If true, skips students who are currently blocked. This is useful for `invite_uids`.
   * If false, blocked students can be handled by `allowReenroll` in `sync_students`.
   */
  skipBlocked: boolean;
  /**
   * If true, re-enrolls blocked/removed students. This is useful for `sync_students`.
   * If false, skips blocked/removed students. This is useful for `invite_uids`.
   */
  allowReenroll: boolean;
  actionDetail?: 'invited' | 'invited_by_manual_sync';
  labels?: StudentLabel[];
  syncLabels?: { updates: Map<string, SyncLabelUpdate>; labelsById: Map<string, StudentLabel> };
}): Promise<void> {
  for (const uid of uids) {
    try {
      const user = await selectOptionalUserByUid(uid);
      if (user) {
        const isInstructor = await callScalar(
          'users_is_instructor_in_course_instance',
          [user.id, courseInstance.id],
          z.boolean(),
        );
        if (isInstructor) {
          job.info(`${uid}: Skipped (instructor)`);
          counts.skippedInstructor++;
          continue;
        }
      }

      const update = syncLabels?.updates.get(uid);
      if (update && syncLabels) {
        const status = await applyStudentSyncLabels({
          update,
          courseInstance,
          authzData,
          labelsById: syncLabels.labelsById,
        });
        if (status === 'blocked') {
          job.info(`${uid}: Unblocked`);
          counts.unblocked++;
        } else if (status === 'removed') {
          job.info(`${uid}: Reenrolled`);
          counts.reenrolled++;
        } else if (status === 'joined' || status === 'invited') {
          job.info(`${uid}: Labels updated`);
          counts.labeledExisting++;
        } else {
          job.info(`${uid}: Invited`);
          counts.invited++;
        }
        continue;
      }

      const existingEnrollment = await selectOptionalEnrollmentByUid({
        courseInstance,
        uid,
        requiredRole: ['Student Data Viewer'],
        authzData,
      });

      if (
        existingEnrollment &&
        ['joined', 'invited'].includes(existingEnrollment.status) &&
        labels.length > 0
      ) {
        await runInTransactionAsync(async () => {
          for (const label of labels) {
            await addLabelToEnrollment({ enrollment: existingEnrollment, label, authzData });
          }
        });
        job.info(
          `${uid}: Applied selected labels (already ${existingEnrollment.status === 'joined' ? 'enrolled' : 'invited'})`,
        );
        counts.labeledExisting++;
        continue;
      }

      if (existingEnrollment?.status === 'joined') {
        job.info(`${uid}: Skipped (already enrolled)`);
        counts.skippedAlreadyJoined++;
        continue;
      }
      if (existingEnrollment?.status === 'invited') {
        job.info(`${uid}: Skipped (already invited)`);
        counts.skippedAlreadyInvited++;
        continue;
      }
      if (skipBlocked && existingEnrollment?.status === 'blocked') {
        job.info(`${uid}: Skipped (blocked)`);
        counts.skippedAlreadyBlocked++;
        continue;
      }
      if (!allowReenroll && existingEnrollment?.status === 'removed') {
        job.info(`${uid}: Skipped (removed)`);
        counts.skippedAlreadyRemoved++;
        continue;
      }

      if (allowReenroll && existingEnrollment?.status === 'blocked') {
        await reenrollEnrollmentFromSync({
          enrollment: existingEnrollment,
          authzData,
          requiredRole: ['Student Data Editor'],
        });
        job.info(`${uid}: Unblocked`);
        counts.unblocked++;
        continue;
      }

      if (allowReenroll && existingEnrollment?.status === 'removed') {
        await reenrollEnrollmentFromSync({
          enrollment: existingEnrollment,
          authzData,
          requiredRole: ['Student Data Editor'],
        });
        job.info(`${uid}: Reenrolled`);
        counts.reenrolled++;
        continue;
      }

      // Keep each invitation and its labels atomic while allowing other students in the batch to succeed.
      await runInTransactionAsync(async () => {
        const enrollment = await inviteStudentByUid({
          courseInstance,
          uid,
          requiredRole: ['Student Data Editor'],
          authzData,
          actionDetail,
        });
        for (const label of labels) {
          await addLabelToEnrollment({ enrollment, label, authzData });
        }
      });
      job.info(`${uid}: Invited`);
      counts.invited++;
    } catch (error) {
      if (actionDetail === 'invited_by_manual_sync' && !(error instanceof HttpStatusError)) {
        Sentry.captureException(error);
      }
      const message = error instanceof Error ? error.message : 'Unknown error';
      job.error(`${uid}: Error - ${message}`);
      counts.errors++;
    }
  }
}
