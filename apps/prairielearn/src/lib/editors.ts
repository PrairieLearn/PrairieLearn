import assert from 'node:assert';
import crypto from 'node:crypto';
import * as path from 'path';

import { Temporal } from '@js-temporal/polyfill';
import debugfn from 'debug';
import { execa } from 'execa';
import fs from 'fs-extra';
import { z } from 'zod';

import { AugmentedError, HttpStatusError } from '@prairielearn/error';
import { html } from '@prairielearn/html';
import { logger } from '@prairielearn/logger';
import * as namedLocks from '@prairielearn/named-locks';
import { contains } from '@prairielearn/path-utils';
import * as sqldb from '@prairielearn/postgres';
import { run } from '@prairielearn/run';

import { selectAssessments, selectAssessmentsReferencingQuestions } from '../models/assessment.js';
import { getLockNameForCoursePath, selectCourseById } from '../models/course.js';
import { selectQuestionsForCourseInstanceCopy } from '../models/question.js';
import { type AssessmentJsonInput, type CalculatorType } from '../schemas/infoAssessment.js';
import { planAssessmentClientFilesSync } from '../sync/assessmentClientFiles.js';
import { type AssessmentEdit, assessmentEditPreservesSharing } from '../sync/assessmentEdit.js';
import {
  type AssessmentLifecycle,
  readPrivateAssessmentLifecycleChange,
} from '../sync/assessmentLifecycle.js';
import * as courseDB from '../sync/course-db.js';
import {
  type QuestionDeletion,
  questionDeletionPreservesSharing,
} from '../sync/questionDeleteSync.js';
import { questionEditsPreserveSharing } from '../sync/questionSync.js';
import { changedSyncFingerprintKeys, getSyncFingerprint } from '../sync/syncFingerprint.js';
import * as syncFromDisk from '../sync/syncFromDisk.js';

import { applyMigrationToAssessmentFile } from './assessment-access-control/migration.js';
import type { AuthzData } from './authz-data-lib.js';
import { b64DecodeUnicode, b64EncodeUnicode } from './base64-util.js';
import type { StaffCourse } from './client/safe-db-types.js';
import { config } from './config.js';
import {
  copyContainedCoursePath,
  readCourseFile,
  readCourseJson,
  resolveCourseEntry,
  resolveCoursePath,
} from './course-files.js';
import { checkoutCourseRevision } from './course-git.js';
import { type PreparedCourseData, syncCourseFromDisk } from './course.js';
import {
  type Assessment,
  AssessmentSchema,
  type Course,
  type CourseInstance,
  CourseInstanceSchema,
  type Question,
  type User,
} from './db-types.js';
import { discoverInfoDirs } from './discover-info-dirs.js';
import {
  computeEncodedFileContentHash,
  computeFileContentHash,
  getDetailsForFile,
} from './editorUtil.js';
import { FileType, getNamesForCopy, getUniqueNames } from './editorUtil.shared.js';
import { features } from './features/index.js';
import { idsEqual } from './id.js';
import { removeQidsFromAssessment, renameQidInAssessment } from './infoAssessment-edits.js';
import { computeStableHash } from './json.js';
import { EXAMPLE_COURSE_PATH, REPOSITORY_ROOT_PATH } from './paths.js';
import { formatJsonWithPrettier } from './prettier.js';
import { qidsToRemoveForQuestions } from './question-deletion-validation.js';
import { type ServerJob, type ServerJobExecutor, createServerJob } from './server-jobs.js';

const sql = sqldb.loadSqlEquiv(import.meta.url);
const debug = debugfn('prairielearn:editors');

function todayAsDatetimeLocal(
  timezone: string,
  instant: Temporal.Instant = Temporal.Now.instant(),
): string {
  const today = instant.toZonedDateTimeISO(timezone).toPlainDate();
  return `${today.toString()}T00:00:00`;
}

function removeStudentSpecificAccessControlRulesForCopy(infoJson: AssessmentJsonInput) {
  if (!Array.isArray(infoJson.accessControl)) return;

  // Student-specific overrides are stored as JSON rule bodies without
  // `labels`, while the student targets live in the database. Copying only the
  // JSON body would create a destination rule with no enrolled students, so
  // copies keep only the default rule and student-label overrides.
  infoJson.accessControl = infoJson.accessControl.filter((rule, index) => {
    if (index === 0) return true;
    return rule.labels != null;
  });
}

function checkSyncResult(result: Awaited<ReturnType<typeof syncCourseFromDisk>>, job: ServerJob) {
  if (result.status === 'sharing_error') {
    throw new Error('Sync completely failed due to invalid question sharing edit.');
  }
  if (result.hadJsonErrors) {
    job.data.hadJsonErrors = true;
    throw new Error('One or more JSON files contained errors and were unable to be synced.');
  }
}

/**
 * The outcome of a "save and sync" edit, derived from the flags that
 * {@link Editor.executeWithServerJob} records on `job.data`.
 *
 * A save-and-sync writes the file to disk (and pushes to git in production),
 * then syncs the affected content or the entire course:
 *
 * - `save_failed`: the edit failed to write or publish.
 * - `sync_failed`: the save succeeded but the sync hard-failed.
 * - `sync_json_errors`: the save succeeded and the sync ran to completion, but
 *   one or more entities had invalid JSON. {@link syncCourseFromDisk} sets
 *   `hadJsonErrors` and throws, so `syncSucceeded` is never set in this case.
 * - `success`: the save and sync both completed cleanly.
 */
export type EditOutcome = 'save_failed' | 'sync_failed' | 'sync_json_errors' | 'success';

/**
 * Interpret the flags an edit job records on `job.data` into a single outcome.
 * This is the canonical reading of that (otherwise untyped) blob; pages that
 * render edit results should dispatch on the returned value rather than
 * re-deriving the meaning of the individual flags.
 */
export function classifyEditOutcome(data: Record<string, unknown>): EditOutcome {
  if (!data.saveSucceeded) return 'save_failed';
  if (data.hadJsonErrors) return 'sync_json_errors';
  if (!data.syncSucceeded) return 'sync_failed';
  return 'success';
}

/** Write copied metadata as an independent regular file rather than through a copied symlink. */
async function writeCopiedMetadataFile(coursePath: string, filePath: string, contents: string) {
  const entry = await resolveCourseEntry(coursePath, filePath);
  if (
    await fs
      .lstat(entry)
      .then((stat) => stat.isSymbolicLink())
      .catch(() => false)
  ) {
    await fs.unlink(entry);
  }
  await fs.writeFile(entry, contents);
}

interface BaseEditorOptions<ResLocals = object> {
  locals: {
    authz_data: Record<string, any>;
    course: Course;
    user: User;
  } & ResLocals;
}

interface BaseEditorOptionsInternal extends BaseEditorOptions {
  description: string;
}

interface WriteResult {
  pathsToAdd: string[];
  commitMessage: string;
  deletedQuestions?: QuestionDeletion['questions'];
  assessmentLifecycle?: AssessmentLifecycle;
}

export abstract class Editor {
  protected authz_data: Record<string, any>;
  protected course: Course;
  protected user: User;
  public readonly description: string;

  protected constructor(params: BaseEditorOptionsInternal) {
    this.authz_data = params.locals.authz_data;
    this.course = params.locals.course;
    this.user = params.locals.user;
    this.description = params.description;
  }

  /**
   * Write changes to disk. Returns an object with that paths that `git` should
   * add and the commit message that should be used.
   *
   * If no files were changed, return null.
   */
  abstract write(): Promise<WriteResult | null>;

  assertCanEdit() {
    // Do not allow users to edit without permission
    if (!this.authz_data.has_course_permission_edit) {
      throw new HttpStatusError(403, 'Access denied (must be course editor)');
    }

    // Do not allow users to edit the exampleCourse
    if (this.course.example_course) {
      throw new HttpStatusError(403, 'Access denied (cannot edit the example course)');
    }
  }

  async prepareServerJob() {
    this.assertCanEdit();
    const serverJob = await createServerJob({
      type: 'sync',
      description: this.description,
      userId: this.user.id,
      authnUserId: this.authz_data.authn_user.id,
      courseId: this.course.id,
    });
    return serverJob;
  }

  async executeWithServerJob(
    serverJob: ServerJobExecutor,
    {
      beforeWrite,
      assessmentEdit,
      questionAssessmentEdit,
    }: {
      beforeWrite?: (job: ServerJob) => Promise<void>;
      assessmentEdit?: AssessmentEdit;
      questionAssessmentEdit?: string;
    } = {},
  ) {
    // We deliberately use `executeUnsafe` here because we want to wait
    // for the edit to complete during the request during which it was
    // made. We use `executeUnsafe` instead of `execute` because we want
    // errors to be thrown and handled by the caller.
    await serverJob.executeUnsafe(async (job) => {
      const gitEnv = process.env;
      if (config.gitSshCommand != null) {
        gitEnv.GIT_SSH_COMMAND = config.gitSshCommand;
      }

      const lockName = getLockNameForCoursePath(this.course.path);
      await namedLocks.doWithLock(lockName, { timeout: 5000 }, async () => {
        const latestCourse = await selectCourseById(this.course.id);
        // File paths and the acquired lock belong to the directory from the request.
        if (latestCourse.path !== this.course.path) {
          throw new Error('The course directory changed. Reload the page before saving.');
        }
        this.course = latestCourse;
        const startGitHash = this.course.commit_hash;

        if (!config.fileEditorUseGit) {
          // If we are not using git (e.g., if we are running locally), then we:
          //
          // - Write changes to disk
          // - Sync changes from disk
          //
          // Unlike the Git path below (which validates the entire checkout via
          // checkoutCourseRevision before calling this.write()), non-git local
          // mode relies on per-editor containment guards for user-supplied paths
          // and copies; other structured editors assume the local checkout is trusted.
          //
          // Either the job ends with a thrown error or with the return statement.

          job.info('Write changes to disk');
          job.data.saveAttempted = true;
          await beforeWrite?.(job);
          await this.write();
          job.data.saveSucceeded = true;

          job.info('Sync changes from disk');
          job.data.syncAttempted = true;
          checkSyncResult(
            await syncCourseFromDisk({
              course: this.course,
              startGitHash,
              job,
              fromWorkingTree: true,
            }),
            job,
          );
          job.data.syncSucceeded = true;

          return;
        }

        // Safety check: refuse to perform git operations if the course is a
        // subdirectory of the PrairieLearn repository. Otherwise the `git clean`
        // and `git reset` commands could delete or modify files with pending changes.
        if (contains(REPOSITORY_ROOT_PATH, this.course.path)) {
          job.fail(
            'Cannot perform git operations on courses inside the PrairieLearn repository. Exiting...',
          );
          return;
        }

        // Safety check: make sure the course has a defined branch and repository.
        if (!this.course.branch || !this.course.repository) {
          job.fail('Git repository or branch are not set for this course. Exiting...');
          return;
        }

        job.info('Update to latest remote origin address');
        await job.exec('git', ['remote', 'set-url', 'origin', this.course.repository], {
          cwd: this.course.path,
          env: gitEnv,
        });

        const remoteBranch = `refs/heads/${this.course.branch}`;
        const gitOptions = { cwd: this.course.path, env: gitEnv };
        const initialRevision = await checkoutCourseRevision(job, gitOptions, {
          branch: this.course.branch,
        });
        const reset = (ref: string) =>
          checkoutCourseRevision(job, gitOptions, { ref, clean: true });
        const editedPaths = new Set<string>();
        let questionDeletion: QuestionDeletion | undefined;
        let assessmentLifecycle: AssessmentLifecycle | undefined;

        const writeAndCommitChanges = async (baseRevision: string) => {
          job.data.saveAttempted = true;

          job.info('Write changes to disk');
          // Validate the entire edit under the course lock, including after a push
          // retry resets to newer remote files. No part may be written before validation.
          await beforeWrite?.(job);
          const writeResult = await this.write();
          assessmentLifecycle = writeResult?.assessmentLifecycle;
          questionDeletion = writeResult?.deletedQuestions && {
            baseRevision,
            questions: writeResult.deletedQuestions,
          };

          if (!writeResult) {
            job.info('No files were changed');
            return;
          }

          writeResult.pathsToAdd.forEach((file) => editedPaths.add(file));
          job.info('Commit changes');
          await job.exec('git', ['add', ...writeResult.pathsToAdd], {
            cwd: this.course.path,
            env: gitEnv,
          });
          await job.exec(
            'git',
            [
              '-c',
              `user.name="${this.user.name}"`,
              '-c',
              `user.email="${this.user.email || this.user.uid}"`,
              'commit',
              '-m',
              writeResult.commitMessage,
            ],
            {
              cwd: this.course.path,
              env: gitEnv,
            },
          );
        };

        let hasIncomingRemoteChanges = false;
        const prepareCandidate = async (
          revision: string,
        ): Promise<PreparedCourseData | undefined> => {
          if (!config.checkSharingOnSync) return;
          const fingerprint = await getSyncFingerprint(this.course);
          const sharingEnabled =
            fingerprint?.features['question-sharing'] ??
            (await features.enabled('question-sharing', {
              course_id: this.course.id,
              institution_id: this.course.institution_id,
            }));
          if (!sharingEnabled) return;

          // Compare with the processed revision so pending remote edits are covered too.
          if (
            startGitHash &&
            fingerprint &&
            !hasIncomingRemoteChanges &&
            !this.course.sync_state?.incomplete &&
            changedSyncFingerprintKeys(this.course.sync_state?.fingerprint ?? null, fingerprint)
              .length === 0
          ) {
            if (questionDeletion) {
              if (
                await questionDeletionPreservesSharing({
                  course: this.course,
                  oldHash: startGitHash,
                  newHash: revision,
                  deletion: questionDeletion,
                })
              ) {
                return;
              }
            } else if (await questionEditsPreserveSharing(this.course, startGitHash, revision)) {
              return;
            } else if (
              assessmentLifecycle &&
              (await readPrivateAssessmentLifecycleChange({
                course: this.course,
                oldHash: startGitHash,
                newHash: revision,
                edit: assessmentLifecycle,
              }))
            ) {
              return;
            } else if (
              assessmentEdit &&
              (await assessmentEditPreservesSharing({
                coursePath: this.course.path,
                oldHash: startGitHash,
                newHash: revision,
                infoPath: assessmentEdit.infoPath,
              }))
            ) {
              return;
            } else if (
              !assessmentEdit &&
              !assessmentLifecycle &&
              (await planAssessmentClientFilesSync({
                course: this.course,
                oldHash: startGitHash,
                newHash: revision,
                editedPaths,
              }))
            ) {
              return;
            }
          }

          const prepare = async () => {
            const data = await courseDB.loadFullCourse(this.course.id, this.course.path);
            if (!(await syncFromDisk.checkSharingConfigurationValid(this.course, data, job))) {
              throw new Error('Invalid sharing operation. Changes were not pushed.');
            }
            return { data, fingerprint, revision };
          };
          return await (fingerprint
            ? features.runWithOverrides(fingerprint.features, prepare)
            : prepare());
        };

        const push = async () => {
          job.info('Push changes to remote git repository');
          await job.exec('git', ['push', 'origin', `HEAD:${remoteBranch}`], {
            cwd: this.course.path,
            env: gitEnv,
            cancelSignal: AbortSignal.timeout(30_000),
          });
        };

        const fetchRemoteRevision = async (candidateRevision: string, baseRevision: string) => {
          job.info('Push could not be confirmed. Fetching the remote revision');
          await job.exec('git', ['fetch', 'origin', remoteBranch], {
            cwd: this.course.path,
            env: gitEnv,
            cancelSignal: AbortSignal.timeout(30_000),
          });
          const revision = await reset('FETCH_HEAD');
          // A fetch confirming our own push does not bring in anyone else's changes.
          hasIncomingRemoteChanges ||= revision !== candidateRevision && revision !== baseRevision;
          return revision;
        };

        const wasPublished = async (candidateRevision: string, remoteRevision: string) => {
          // A push can reach the remote even when the client reports a timeout.
          const ancestry = await execa(
            'git',
            ['merge-base', '--is-ancestor', candidateRevision, remoteRevision],
            {
              cwd: this.course.path,
              env: gitEnv,
              reject: false,
            },
          );
          if (ancestry.exitCode !== 0 && ancestry.exitCode !== 1) {
            throw new Error('Could not verify whether the edit reached the remote.', {
              cause: ancestry,
            });
          }
          return ancestry.exitCode === 0;
        };

        let confirmedRevision: string | undefined;
        let preparedCourseData: PreparedCourseData | undefined;
        const syncConfirmedRevision = async (revision: string) => {
          job.info('Sync changes from disk');
          job.data.syncAttempted = true;
          checkSyncResult(
            await syncCourseFromDisk({
              course: this.course,
              startGitHash,
              expectedRevision: revision,
              job,
              preparedCourseData,
              editedPaths: job.data.saveSucceeded ? [...editedPaths] : [],
              forceFull: hasIncomingRemoteChanges,
              questionDeletion: job.data.saveSucceeded ? questionDeletion : undefined,
              assessmentEdit: job.data.saveSucceeded ? assessmentEdit : undefined,
              assessmentLifecycle: job.data.saveSucceeded ? assessmentLifecycle : undefined,
              questionAssessmentEdit: job.data.saveSucceeded ? questionAssessmentEdit : undefined,
            }),
            job,
          );
          job.data.syncSucceeded = true;
        };
        try {
          await writeAndCommitChanges(initialRevision);
          const candidateRevision = await reset('HEAD');
          preparedCourseData = await prepareCandidate(candidateRevision);

          // Push optimistically. Fetch only when Git cannot confirm a push.
          try {
            await push();
            confirmedRevision = candidateRevision;
          } catch {
            confirmedRevision = await fetchRemoteRevision(candidateRevision, initialRevision);
            if (!(await wasPublished(candidateRevision, confirmedRevision))) {
              const retryBase = confirmedRevision;
              editedPaths.clear();
              await writeAndCommitChanges(retryBase);
              const retryRevision = await reset('HEAD');
              preparedCourseData = await prepareCandidate(retryRevision);
              try {
                await push();
                confirmedRevision = retryRevision;
              } catch (retryError) {
                confirmedRevision = await fetchRemoteRevision(retryRevision, retryBase);
                if (!(await wasPublished(retryRevision, confirmedRevision))) throw retryError;
              }
            }
          }
          job.data.saveSucceeded = true;
        } catch (saveError) {
          try {
            await reset(confirmedRevision ?? initialRevision);
            if (confirmedRevision) await syncConfirmedRevision(confirmedRevision);
          } catch (recoveryError) {
            // Preserve the original save failure if recovery fails too.
            job.error(
              recoveryError instanceof Error ? recoveryError.message : String(recoveryError),
            );
          }
          throw saveError;
        }
        await syncConfirmedRevision(confirmedRevision);
      });
    });
  }

  /**
   * Remove empty preceding subfolders for a question, assessment, etc. based on its ID.
   * This should be run after renames or deletes to prevent syncing issues.
   * @param rootDirectory Root directory that the items are being stored in.
   * @param id Item to delete root subfolders for, relative from the root directory.
   */
  async removeEmptyPrecedingSubfolders(rootDirectory: string, id: string) {
    const idSplit = id.split(path.sep);

    // Start deleting subfolders in reverse order
    const reverseFolders = idSplit.slice(0, -1).reverse();
    debug('Checking folders', reverseFolders);

    let seenNonemptyFolder = false;
    for (const index of reverseFolders.keys()) {
      if (!seenNonemptyFolder) {
        const delPath = path.join(rootDirectory, ...idSplit.slice(0, idSplit.length - 1 - index));
        debug('Checking', delPath);

        const files = await fs.readdir(delPath);

        // Delete the subfolder if it's empty, otherwise stop here
        if (files.length > 0) {
          debug(delPath, 'is nonempty, stopping here.');
          debug('Folder contains', files);
          seenNonemptyFolder = true;
        } else {
          debug('No files, deleting', delPath);
          await fs.remove(delPath);
        }
      }
    }
  }
}

/**
 * Validates that a new QID does not conflict with any existing question QIDs
 * by being a subdirectory or parent directory of an existing question. The sync
 * process stops recursing into subdirectories once it finds an info.json, so
 * nesting one question inside another would make the nested question invisible.
 *
 * @param newQid - The QID to validate.
 * @param existingQids - List of existing question QIDs.
 * @param skipQid - Optional QID to skip (e.g., the question being renamed).
 */
function validateQidNesting(newQid: string, existingQids: string[], skipQid?: string): void {
  const normalizedNewQid = path.normalize(newQid);
  for (const existingQid of existingQids) {
    if (skipQid != null && existingQid === skipQid) continue;

    const normalizedExistingQid = path.normalize(existingQid);
    if (normalizedNewQid.startsWith(normalizedExistingQid + '/')) {
      throw new AugmentedError(
        `The QID "${newQid}" is a subdirectory of the existing question "${existingQid}". A question cannot be nested inside another question's directory.`,
        {
          info: html`
            <p>
              The QID <code>${newQid}</code> is a subdirectory of the existing question
              <code>${existingQid}</code>. A question cannot be nested inside another question's
              directory.
            </p>
          `,
        },
      );
    }
    if (normalizedExistingQid.startsWith(normalizedNewQid + '/')) {
      throw new AugmentedError(
        `The QID "${newQid}" would be a parent directory of the existing question "${existingQid}". A question cannot contain another question's directory.`,
        {
          info: html`
            <p>
              The QID <code>${newQid}</code> would be a parent directory of the existing question
              <code>${existingQid}</code>. A question cannot contain another question's directory.
            </p>
          `,
        },
      );
    }
  }
}

export class AssessmentCopyEditor extends Editor {
  private assessment: Assessment;
  private course_instance: CourseInstance;
  private short_name_new?: string;
  private title_new?: string;
  private number_new?: string;
  private set_new?: string;

  public readonly uuid: string;

  constructor(
    params: BaseEditorOptions<{ course_instance: CourseInstance; assessment: Assessment }> & {
      short_name_new?: string;
      title_new?: string;
      number_new?: string;
      set_new?: string;
    },
  ) {
    const { course_instance, assessment } = params.locals;

    // AssessmentCopyEditor currently only supports copies within the same
    // course instance. If that changes, label-targeted access-control rules
    // need explicit handling because their labels may not exist in the target
    // course instance.
    assert(
      idsEqual(course_instance.course_id, params.locals.course.id),
      'course instance must belong to the current course',
    );
    assert(
      idsEqual(assessment.course_instance_id, course_instance.id),
      'assessment must belong to the course instance',
    );

    super({
      ...params,
      description: `${course_instance.short_name}: Copy assessment ${assessment.short_name}`,
    });

    this.assessment = assessment;
    this.course_instance = course_instance;
    this.short_name_new = params.short_name_new;
    this.title_new = params.title_new;
    this.number_new = params.number_new;
    this.set_new = params.set_new;

    this.uuid = crypto.randomUUID();
  }

  async write(): Promise<WriteResult> {
    assert(this.course_instance.short_name, 'course_instance.short_name is required');
    assert(this.assessment.short_name, 'assessment.short_name is required');

    debug('AssessmentCopyEditor: write()');
    const assessmentsPath = path.join(
      this.course.path,
      'courseInstances',
      this.course_instance.short_name,
      'assessments',
    );

    let shortName: string;
    let assessmentTitle: string;
    if (this.short_name_new !== undefined && this.title_new !== undefined) {
      shortName = this.short_name_new;
      assessmentTitle = this.title_new;
    } else {
      debug('Get all existing long names');
      const assessments = await selectAssessments({ course_instance_id: this.course_instance.id });
      const oldNamesLong = assessments.map((row) => row.title).filter((title) => title !== null);

      debug('Get all existing short names');
      const oldNamesShort = await discoverInfoDirs(assessmentsPath, 'infoAssessment.json');

      debug('Generate short name and title');
      const names = getNamesForCopy(
        this.assessment.short_name,
        oldNamesShort,
        this.assessment.title,
        oldNamesLong,
      );
      shortName = names.shortName;
      assessmentTitle = names.longName;
    }
    const assessmentPath = await resolveCourseEntry(
      this.course.path,
      path.join(assessmentsPath, shortName),
    );

    const fromPath = path.join(assessmentsPath, this.assessment.short_name);

    debug(`Copy question from ${fromPath} to ${assessmentPath}`);
    await copyContainedCoursePath(this.course.path, fromPath, assessmentPath, {
      newDirectory: true,
    });

    debug('Read infoAssessment.json');
    const infoJson = await readCourseJson<AssessmentJsonInput>(
      this.course.path,
      path.join(fromPath, 'infoAssessment.json'),
    );

    delete infoJson.shareSourcePublicly;
    removeStudentSpecificAccessControlRulesForCopy(infoJson);
    for (const rule of infoJson.accessControl ?? []) {
      if (rule.integrations) {
        delete rule.integrations.prairieTest;
        if (Object.keys(rule.integrations).length === 0) {
          delete rule.integrations;
        }
      }
    }
    if (infoJson.allowAccess) {
      // Removing only the exam UUID would broaden access beyond that PrairieTest exam.
      infoJson.allowAccess = infoJson.allowAccess.filter((rule) => !rule.examUuid);
    }

    debug('Write infoAssessment.json with new title and uuid');
    infoJson.title = assessmentTitle;
    infoJson.uuid = this.uuid;
    if (this.number_new) {
      infoJson.number = this.number_new;
    }
    if (this.set_new) {
      infoJson.set = this.set_new;
    }

    const formattedJson = await formatJsonWithPrettier(JSON.stringify(infoJson));
    await writeCopiedMetadataFile(
      this.course.path,
      path.join(assessmentPath, 'infoAssessment.json'),
      formattedJson,
    );

    return {
      pathsToAdd: [assessmentPath],
      commitMessage: `${this.course_instance.short_name}: copy assessment ${this.assessment.short_name} to ${shortName}`,
      assessmentLifecycle: {
        kind: 'copy',
        courseInstanceId: this.course_instance.id,
        assessmentShortName: shortName,
        uuid: this.uuid,
      },
    };
  }
}

export class AssessmentDeleteEditor extends Editor {
  private course_instance: CourseInstance;
  private assessment: Assessment;

  constructor(
    params: BaseEditorOptions<{ course_instance: CourseInstance; assessment: Assessment }>,
  ) {
    const { course_instance, assessment } = params.locals;

    super({
      ...params,
      description: `${course_instance.short_name}: Delete assessment ${assessment.short_name}`,
    });

    this.course_instance = course_instance;
    this.assessment = assessment;
  }

  async write() {
    assert(this.course_instance.short_name, 'course_instance.short_name is required');
    assert(this.assessment.short_name, 'assessment.short_name is required');

    debug('AssessmentDeleteEditor: write()');
    const deletePath = path.join(
      this.course.path,
      'courseInstances',
      this.course_instance.short_name,
      'assessments',
    );
    await fs.remove(path.join(deletePath, this.assessment.short_name));
    await this.removeEmptyPrecedingSubfolders(deletePath, this.assessment.short_name);

    return {
      pathsToAdd: [path.join(deletePath, this.assessment.short_name)],
      commitMessage: `${this.course_instance.short_name}: delete assessment ${this.assessment.short_name}`,
    };
  }
}

export class AssessmentRenameEditor extends Editor {
  private short_name_new: string;
  private course_instance: CourseInstance;
  private assessment: Assessment;

  constructor(
    params: BaseEditorOptions<{ course_instance: CourseInstance; assessment: Assessment }> & {
      short_name_new: string;
    },
  ) {
    const { course_instance, assessment } = params.locals;

    super({
      ...params,
      description: `${course_instance.short_name}: Rename assessment ${assessment.short_name}`,
    });

    this.short_name_new = params.short_name_new;
    this.course_instance = course_instance;
    this.assessment = assessment;
  }

  async write(): Promise<WriteResult | null> {
    assert(this.course_instance.short_name, 'course_instance.short_name is required');
    assert(this.assessment.short_name, 'assessment.short_name is required');

    debug('AssessmentRenameEditor: write()');
    const assessmentsPath = path.join(
      this.course.path,
      'courseInstances',
      this.course_instance.short_name,
      'assessments',
    );
    const oldPath = path.normalize(path.join(assessmentsPath, this.assessment.short_name));
    const newPath = path.normalize(path.join(assessmentsPath, this.short_name_new));

    // Skip editing if the paths are the same.
    if (oldPath === newPath) return null;

    // Ensure that the assessment folder path is fully contained in the assessments directory
    if (!contains(assessmentsPath, newPath)) {
      throw new AugmentedError('Invalid folder path', {
        info: html`
          <p>The updated path of the assessments folder</p>
          <div class="container">
            <pre class="bg-dark text-white rounded p-2">${newPath}</pre>
          </div>
          <p>must be inside the root directory</p>
          <div class="container">
            <pre class="bg-dark text-white rounded p-2">${assessmentsPath}</pre>
          </div>
        `,
      });
    }

    debug(`Move files from ${oldPath} to ${newPath}`);
    await fs.move(oldPath, newPath, { overwrite: false });
    await this.removeEmptyPrecedingSubfolders(assessmentsPath, this.assessment.short_name);

    return {
      pathsToAdd: [oldPath, newPath],
      commitMessage: `${this.course_instance.short_name}: rename assessment ${this.assessment.short_name} to ${this.short_name_new}`,
      assessmentLifecycle: this.assessment.uuid
        ? {
            kind: 'rename',
            courseInstanceId: this.course_instance.id,
            assessmentShortName: this.short_name_new,
            uuid: this.assessment.uuid,
            previous: { id: this.assessment.id, assessmentShortName: this.assessment.short_name },
          }
        : undefined,
    };
  }
}

export class AssessmentAddEditor extends Editor {
  private course_instance: CourseInstance;

  public readonly uuid: string;
  private short_name: string;
  private title: string;
  private type: 'Homework' | 'Exam';
  private set: string;
  private module?: string;

  constructor(
    params: BaseEditorOptions<{ course_instance: CourseInstance }> & {
      short_name: string;
      title: string;
      type: 'Homework' | 'Exam';
      set: string;
      module?: string;
    },
  ) {
    const { course_instance } = params.locals;

    super({
      ...params,
      description: `${course_instance.short_name}: Add assessment`,
    });

    this.course_instance = course_instance;

    this.uuid = crypto.randomUUID();

    this.short_name = params.short_name;
    this.title = params.title;
    this.type = params.type;
    this.set = params.set;
    this.module = params.module;
  }

  async write(): Promise<WriteResult> {
    assert(this.course_instance.short_name, 'course_instance.short_name is required');

    debug('AssessmentAddEditor: write()');
    const assessmentsPath = path.join(
      this.course.path,
      'courseInstances',
      this.course_instance.short_name,
      'assessments',
    );

    debug('Get existing long names in the same assessment set');
    const assessments = await selectAssessments({ course_instance_id: this.course_instance.id });
    const oldNamesLong = assessments
      .filter(
        (assessment) => assessment.title !== null && assessment.assessment_set.name === this.set,
      )
      .map((row) => row.title!);
    const nextAssessmentNumber =
      Math.max(
        0,
        ...assessments
          .filter((assessment) => assessment.assessment_set.name === this.set)
          .map((assessment) => Number(assessment.number))
          .filter(Number.isInteger),
      ) + 1;

    debug('Get all existing short names');
    const oldNamesShort = await discoverInfoDirs(assessmentsPath, 'infoAssessment.json');

    debug('Generate short name and title');
    const { shortName, longName: assessmentTitle } = getUniqueNames({
      shortNames: oldNamesShort,
      longNames: oldNamesLong,
      shortName: this.short_name,
      longName: this.title,
    });

    const assessmentPath = path.join(assessmentsPath, shortName);

    // Ensure that the assessment folder path is fully contained in the assessments directory
    if (!contains(assessmentsPath, assessmentPath)) {
      throw new AugmentedError('Invalid folder path', {
        info: html`
          <p>The path of the assessments folder to add</p>
          <div class="container">
            <pre class="bg-dark text-white rounded p-2">${assessmentPath}</pre>
          </div>
          <p>must be inside the root directory</p>
          <div class="container">
            <pre class="bg-dark text-white rounded p-2">${assessmentsPath}</pre>
          </div>
        `,
      });
    }

    debug('Write infoAssessment.json');

    const infoJson = {
      uuid: this.uuid,
      type: this.type,
      title: assessmentTitle,
      set: this.set,
      module: this.module,
      number: nextAssessmentNumber.toString(),
      accessControl: [],
      zones: [],
    };
    const formattedJson = await formatJsonWithPrettier(JSON.stringify(infoJson));

    // We use outputFile to create the directory assessmentPath if it
    // does not exist (which it shouldn't). We use the file system flag 'wx'
    // to throw an error if `assessmentPath` already exists.
    await fs.outputFile(path.join(assessmentPath, 'infoAssessment.json'), formattedJson, {
      flag: 'wx',
    });

    return {
      pathsToAdd: [assessmentPath],
      commitMessage: `${this.course_instance.short_name}: add assessment ${shortName}`,
      assessmentLifecycle: {
        kind: 'create',
        courseInstanceId: this.course_instance.id,
        assessmentShortName: shortName,
        uuid: this.uuid,
      },
    };
  }
}

export class CourseInstanceCopyEditor extends Editor {
  private course_instance: CourseInstance;
  private from_course: Course | StaffCourse;
  private from_path: string;
  private is_transfer: boolean;
  private metadataOverrides?: Record<string, any>;
  private accessControlMigration?: {
    strategy: 'migrate' | 'keep' | 'clear';
    clearIncompatible: boolean;
  };

  public readonly uuid: string;

  constructor(
    params: BaseEditorOptions & {
      from_course: Course | StaffCourse;
      from_path: string;
      course_instance: CourseInstance;
      metadataOverrides?: Record<string, any>;
      accessControlMigration?: {
        strategy: 'migrate' | 'keep' | 'clear';
        clearIncompatible: boolean;
      };
    },
  ) {
    const is_transfer = !idsEqual(params.locals.course.id, params.from_course.id);
    super({
      ...params,
      description: `Copy course instance ${params.course_instance.short_name}${is_transfer ? ` from ${params.from_course.short_name}` : ''}`,
    });
    this.course_instance = params.course_instance;
    this.from_course = params.from_course;
    this.from_path = params.from_path;
    this.is_transfer = is_transfer;
    this.metadataOverrides = params.metadataOverrides;
    this.accessControlMigration = params.accessControlMigration;

    this.uuid = crypto.randomUUID();
  }

  async write() {
    assert(this.course_instance.short_name, 'course_instance.short_name is required');

    debug('CourseInstanceCopyEditor: write()');
    const courseInstancesPath = path.join(this.course.path, 'courseInstances');

    debug('Get all existing long names');
    const oldNamesLong = await sqldb.queryScalars(
      sql.select_course_instances_with_course,
      { course_id: this.course.id },
      z.string(),
    );

    debug('Get all existing short names');
    const oldNamesShort = await discoverInfoDirs(courseInstancesPath, 'infoCourseInstance.json');

    // NOTE: The public course instance copy page currently does not support customizing these.
    debug('Generate short_name and long_name');
    let shortName = this.course_instance.short_name;
    let longName = this.course_instance.long_name;
    if (oldNamesShort.includes(shortName) || (longName && oldNamesLong.includes(longName))) {
      const names = getNamesForCopy(
        this.course_instance.short_name,
        oldNamesShort,
        this.course_instance.long_name,
        oldNamesLong,
      );
      shortName = names.shortName;
      longName = names.longName;
    }
    const courseInstancePath = await resolveCourseEntry(
      this.course.path,
      path.join(courseInstancesPath, shortName),
    );
    const sourceRoot = contains(this.from_course.path, this.from_path)
      ? this.from_course.path
      : this.from_path;

    debug(`Copy course instance from ${this.from_path} to ${courseInstancePath}`);
    await copyContainedCoursePath(sourceRoot, this.from_path, courseInstancePath, {
      newDirectory: true,
      dereference: sourceRoot !== this.course.path,
    });

    // Without Git, a later question copy can fail after earlier copies succeeded.
    await using cleanup =
      this.is_transfer && !config.fileEditorUseGit ? new AsyncDisposableStack() : null;
    cleanup?.defer(() => fs.remove(courseInstancePath));

    debug('Read infoCourseInstance.json');
    const infoJson = await readCourseJson(
      sourceRoot,
      path.join(this.from_path, 'infoCourseInstance.json'),
    );

    const pathsToAdd: string[] = [];
    if (this.is_transfer) {
      if (!this.from_course.sharing_name) {
        throw new AugmentedError("Can't copy from course which hasn't declared a sharing name", {});
      }

      const existingQuestionUuids = new Set(await selectQuestionUuidsForCourse(this.course));
      const existingQuestionTitles = await selectQuestionTitlesForCourse(this.course);
      const existingQuestionQids = await discoverInfoDirs(
        path.join(this.course.path, 'questions'),
        'info.json',
      );

      const questionsForCopy = await selectQuestionsForCourseInstanceCopy(this.course_instance.id);
      const questionsToLink = new Set(
        questionsForCopy.filter((q) => !q.should_copy).map((q) => q.qid),
      );
      const questionsToCopy = new Set(questionsForCopy.filter((q) => q.should_copy));

      // Map of QIDs in the original assessments to the new QIDs in the target course.
      const newQids: Record<string, string> = {};

      for (const question of questionsToCopy) {
        // This shouldn't happen in practice; this is just to satisfy TypeScript.
        assert(question.qid, 'question.qid is required');

        const from_path = path.join(this.from_course.path, 'questions', question.qid);
        const from_qid = path.join(this.from_course.sharing_name, question.qid);

        // If we previously copied the same question from the same course, this
        // will avoid QID/title collisions by appending things like `_copy1` and
        // `(copy 1)` to QIDs and titles, respectively.
        //
        // TODO: Ideally, we'd want to deduplicate questions if possible. That is,
        // if a question was previously copied via another course instance, we can
        // just reuse it instead of copying it again. This will require some way
        // to intelligently compare questions:
        // - We'd need to compare the files (`question.html`, `server.py`, everything
        //   but the JSON file).
        // - We'd need to compare the JSON file, while ignoring things that don't
        //   change the behavior of the question, such as UUID, title, tags, topics, etc.
        // If questions are identical, we can just reuse the one that was copied before.

        // We'll make a best-effort attempt to preserve the UUID when copying a question,
        // as that will in theory allow us to track the usage of copied questions across
        // different courses. This would also let us perform the deduplication proposed
        // above even when questions have had their QIDs changed in the target course.
        const uuid = run(() => {
          // All non-deleted questions should have a UUID.
          assert(question.uuid, 'question.uuid is required');

          if (existingQuestionUuids.has(question.uuid)) return crypto.randomUUID();

          return question.uuid;
        });

        // For reasons that are lost to time, the `file_transfers` machinery that course instance
        // copying utilizes first copies files from the source course to a temporary directory,
        // and then completes the copy by moving the files to the target course. However, we opted
        // not to use this mechanism to copy questions, as we think it's largely unnecessary.
        //
        // TODO: in the future, update `file_transfers` to copy content directly from the source
        // course to the target course. To avoid races, we'd want to store just the _intent_ to copy
        // a question or course instance, and then when we want to complete the copy, we'd grab a
        // lock on both the source and target courses, then perform the copy.
        // To avoid deadlocks we'll need to take these locks in a universal order,
        // such as ordering the two courses by `id` and locking in that order.
        const { questionPath, qid } = await copyQuestion({
          course: this.course,
          from_course: this.from_course,
          from_path,
          from_qid,
          source_qid: question.qid,
          uuid,
          existingTitles: existingQuestionTitles,
          existingQids: existingQuestionQids,
        });

        newQids[question.qid] = qid;
        pathsToAdd.push(questionPath);
        cleanup?.defer(() => fs.remove(questionPath));
      }

      // Update the infoAssessment.json files to include the course sharing name for each question
      // It's OK that we are writing these directly to disk because when copying to another course
      // we are working from a temporary folder
      await updateInfoAssessmentFilesForTargetCourse(
        this.course_instance.id,
        courseInstancePath,
        this.from_course.sharing_name,
        questionsToLink,
        newQids,
      );
    }

    debug('Write infoCourseInstance.json with new longName and uuid');
    infoJson.longName = longName;
    infoJson.uuid = this.uuid;

    // Clear access rules to avoid leaking student PII or unexpectedly
    // making the copied course instance available to users.
    // Note: this means that copied course instances will be switched to the modern publishing
    // system.
    delete infoJson.allowAccess;

    // We do not want to preserve sharing settings when copying a course instance
    delete infoJson.shareSourcePublicly;

    Object.assign(infoJson, this.metadataOverrides ?? {});

    const formattedJson = await formatJsonWithPrettier(JSON.stringify(infoJson));
    await writeCopiedMetadataFile(
      this.course.path,
      path.join(courseInstancePath, 'infoCourseInstance.json'),
      formattedJson,
    );

    const assessmentsPath = path.join(courseInstancePath, 'assessments');
    if (
      await fs
        .lstat(assessmentsPath)
        .then((stat) => stat.isSymbolicLink())
        .catch(() => false)
    ) {
      const sourceAssessments = await resolveCoursePath(
        sourceRoot,
        path.join(this.from_path, 'assessments'),
      );
      await fs.unlink(assessmentsPath);
      await copyContainedCoursePath(sourceRoot, sourceAssessments, assessmentsPath);
    }
    const assessmentDirs = await discoverInfoDirs(assessmentsPath, 'infoAssessment.json');
    for (const dir of assessmentDirs) {
      const destInfoPath = await resolveCourseEntry(
        this.course.path,
        path.join(assessmentsPath, dir, 'infoAssessment.json'),
      );
      if ((await fs.lstat(destInfoPath)).isSymbolicLink()) {
        const sourceRaw = await readCourseFile(
          sourceRoot,
          path.join(this.from_path, 'assessments', dir, 'infoAssessment.json'),
        );
        await fs.unlink(destInfoPath);
        await fs.writeFile(destInfoPath, sourceRaw);
      }

      if (this.accessControlMigration && this.accessControlMigration.strategy !== 'keep') {
        await applyMigrationToAssessmentFile(
          destInfoPath,
          this.accessControlMigration.strategy,
          this.accessControlMigration.clearIncompatible,
          this.metadataOverrides?.publishing?.startDate ??
            todayAsDatetimeLocal(this.course_instance.display_timezone),
        );
      }

      const assessmentInfoJson = await readCourseJson<AssessmentJsonInput>(
        this.course.path,
        destInfoPath,
      );
      removeStudentSpecificAccessControlRulesForCopy(assessmentInfoJson);
      const formattedAssessmentInfoJson = await formatJsonWithPrettier(
        JSON.stringify(assessmentInfoJson),
      );
      await fs.writeFile(destInfoPath, formattedAssessmentInfoJson);
    }

    pathsToAdd.push(courseInstancePath);
    cleanup?.move();
    return {
      pathsToAdd,
      commitMessage: `copy course instance ${this.course_instance.short_name}${this.is_transfer ? ` (from ${this.from_course.short_name})` : ''} to ${shortName}`,
    };
  }
}

async function updateInfoAssessmentFilesForTargetCourse(
  courseInstanceId: string,
  courseInstancePath: string,
  fromCourseSharingName: string,
  questionsToImport: Set<string | null>,
  newQids: Record<string, string>,
) {
  const assessments = await selectAssessments({ course_instance_id: courseInstanceId });
  for (const assessment of assessments) {
    // The column is technically nullable, but in practice all assessments have a short name
    assert(assessment.short_name !== null, 'assessment.short_name is required');
    const infoPath = path.join(
      courseInstancePath,
      'assessments',
      assessment.short_name,
      'infoAssessment.json',
    );

    const infoJson = await fs.readJson(infoPath);

    // We do not want to preserve certain settings when copying an assessment to another course
    delete infoJson.shareSourcePublicly;
    delete infoJson.allowAccess;
    infoJson.accessControl = [];

    function shouldAddSharingPrefix(qid: string) {
      return qid && !qid.startsWith('@') && questionsToImport.has(qid);
    }

    // Rewrite the question IDs to include the course sharing name,
    // or to point to the new path if the question was copied
    for (const zone of infoJson.zones) {
      for (const question of zone.questions) {
        if (question.id) {
          if (question.id in newQids) {
            question.id = newQids[question.id];
          } else if (shouldAddSharingPrefix(question.id)) {
            question.id = `@${fromCourseSharingName}/${question.id}`;
          }
        } else if (question.alternatives) {
          for (const alternative of question.alternatives) {
            if (alternative.id in newQids) {
              alternative.id = newQids[alternative.id];
            } else if (shouldAddSharingPrefix(alternative.id)) {
              alternative.id = `@${fromCourseSharingName}/${alternative.id}`;
            }
          }
        }
      }
    }
    await fs.writeJson(infoPath, infoJson, { spaces: 4 });
  }
}

export class CourseInstanceDeleteEditor extends Editor {
  private course_instance: CourseInstance;

  constructor(params: BaseEditorOptions<{ course_instance: CourseInstance }>) {
    const { course_instance } = params.locals;

    super({
      ...params,
      description: `Delete course instance ${course_instance.short_name}`,
    });

    this.course_instance = course_instance;
  }

  async write() {
    assert(this.course_instance.short_name, 'course_instance.short_name is required');

    debug('CourseInstanceDeleteEditor: write()');
    const deletePath = path.join(this.course.path, 'courseInstances');
    await fs.remove(path.join(deletePath, this.course_instance.short_name));
    await this.removeEmptyPrecedingSubfolders(deletePath, this.course_instance.short_name);

    return {
      pathsToAdd: [path.join(deletePath, this.course_instance.short_name)],
      commitMessage: `delete course instance ${this.course_instance.short_name}`,
    };
  }
}

export class CourseInstanceRenameEditor extends Editor {
  private ciid_new: string;
  private course_instance: CourseInstance;

  constructor(
    params: BaseEditorOptions<{ course_instance: CourseInstance }> & { ciid_new: string },
  ) {
    const {
      locals: { course_instance },
      ciid_new,
    } = params;

    super({
      ...params,
      description: `Rename course instance ${course_instance.short_name} to ${ciid_new}`,
    });

    this.ciid_new = ciid_new;
    this.course_instance = course_instance;
  }

  async write() {
    assert(this.course_instance.short_name, 'course_instance.short_name is required');

    debug('CourseInstanceRenameEditor: write()');
    const courseInstancesPath = path.join(this.course.path, 'courseInstances');
    const oldPath = path.join(courseInstancesPath, this.course_instance.short_name);
    const newPath = path.join(courseInstancesPath, this.ciid_new);

    // Skip editing if the paths are the same.
    if (oldPath === newPath) return null;

    // Ensure that the updated course instance folder path is fully contained in the course instances directory
    if (!contains(courseInstancesPath, newPath)) {
      throw new AugmentedError('Invalid folder path', {
        info: html`
          <p>The updated path of the course instance folder</p>
          <div class="container">
            <pre class="bg-dark text-white rounded p-2">${newPath}</pre>
          </div>
          <p>must be inside the root directory</p>
          <div class="container">
            <pre class="bg-dark text-white rounded p-2">${courseInstancesPath}</pre>
          </div>
        `,
      });
    }

    debug(`Move files from ${oldPath} to ${newPath}`);
    await fs.move(oldPath, newPath, { overwrite: false });
    await this.removeEmptyPrecedingSubfolders(
      path.join(this.course.path, 'courseInstances'),
      this.course_instance.short_name,
    );

    return {
      pathsToAdd: [oldPath, newPath],
      commitMessage: `rename course instance ${this.course_instance.short_name} to ${this.ciid_new}`,
    };
  }
}

export class CourseInstanceAddEditor extends Editor {
  public readonly uuid: string;
  private short_name: string;
  private long_name: string;
  private metadataOverrides?: Record<string, any>;

  constructor(
    params: BaseEditorOptions & {
      short_name: string;
      long_name: string;
      metadataOverrides?: Record<string, any>;
    },
  ) {
    super({
      ...params,
      description: 'Add course instance',
    });

    this.uuid = crypto.randomUUID();

    this.short_name = params.short_name;
    this.long_name = params.long_name;
    this.metadataOverrides = params.metadataOverrides;
  }

  async write() {
    debug('CourseInstanceAddEditor: write()');
    const courseInstancesPath = path.join(this.course.path, 'courseInstances');

    // At this point, upstream code should have already validated
    // the short name using `validateShortName` from `short-name.ts`.

    // If upstream code has not done this, that could lead to a path traversal attack.
    const courseInstancePath = path.join(courseInstancesPath, this.short_name);

    // Ensure that the new course instance folder path is fully contained in the course instances directory
    if (!contains(courseInstancesPath, courseInstancePath)) {
      throw new AugmentedError('Invalid folder path', {
        info: html`
          <p>The path of the course instance folder to add</p>
          <div class="container">
            <pre class="bg-dark text-white rounded p-2">${courseInstancePath}</pre>
          </div>
          <p>must be inside the root directory</p>
          <div class="container">
            <pre class="bg-dark text-white rounded p-2">${courseInstancesPath}</pre>
          </div>
        `,
      });
    }

    debug('Write infoCourseInstance.json');

    const infoJson: Record<string, any> = {
      uuid: this.uuid,
      longName: this.long_name,
      ...this.metadataOverrides,
    };
    const formattedJson = await formatJsonWithPrettier(JSON.stringify(infoJson));

    // We use outputFile to create the directory courseInstancePath if it
    // does not exist (which it shouldn't). We use the file system flag 'wx' to
    // throw an error if this.courseInstancePath already exists.
    await fs.outputFile(path.join(courseInstancePath, 'infoCourseInstance.json'), formattedJson, {
      flag: 'wx',
    });

    return {
      pathsToAdd: [courseInstancePath],
      commitMessage: `add course instance ${this.short_name}`,
    };
  }
}

export class QuestionAddEditor extends Editor {
  public readonly uuid: string;

  private qid?: string;
  private title?: string;
  private template_source?: 'empty' | 'example' | 'course';
  private template_qid?: string;
  private files?: Record<string, string>;
  private isDraft?: boolean;

  constructor(
    params: BaseEditorOptions & {
      qid?: string;
      title?: string;
      template_source?: 'empty' | 'example' | 'course';
      template_qid?: string;
      files?: Record<string, string>;
      isDraft?: boolean;
    },
  ) {
    super({
      ...params,
      description: 'Add question',
    });

    this.uuid = crypto.randomUUID();
    this.qid = params.qid;
    this.title = params.title;
    this.template_source = params.template_source;
    this.template_qid = params.template_qid;
    this.files = params.files;
    this.isDraft = params.isDraft;
  }

  async write() {
    debug('QuestionAddEditor: write()');
    const questionsPath = await resolveCoursePath(this.course.path, 'questions');
    const existingQids = await discoverInfoDirs(questionsPath, 'info.json');

    const { qid, title } = await run(async () => {
      if (!(this.qid && this.title) && this.isDraft) {
        let draftNumber = await sqldb.queryScalar(
          sql.update_draft_number,
          { course_id: this.course.id },
          z.number(),
        );

        while (
          await fs.pathExists(path.join(questionsPath, '__drafts__', `draft_${draftNumber}`))
        ) {
          // increment and sync to postgres
          draftNumber = await sqldb.queryScalar(
            sql.update_draft_number,
            { course_id: this.course.id },
            z.number(),
          );
        }

        return { qid: `__drafts__/draft_${draftNumber}`, title: `draft #${draftNumber}` };
      }

      debug('Get all existing long names');
      const oldNamesLong = await selectQuestionTitlesForCourse(this.course);

      debug('Generate qid and title');
      const { shortName, longName } = getUniqueNames({
        shortNames: existingQids,
        longNames: oldNamesLong,
        shortName: this.qid,
        longName: this.title,
      });

      return { qid: shortName, title: longName };
    });

    const newQuestionPath = await resolveCourseEntry(
      this.course.path,
      path.join(questionsPath, qid),
    );

    // Ensure that the question folder path is fully contained in the questions directory of the course
    if (!contains(questionsPath, newQuestionPath)) {
      throw new AugmentedError('Invalid folder path', {
        info: html`
          <p>The path of the question folder to add</p>
          <div class="container">
            <pre class="bg-dark text-white rounded p-2">${newQuestionPath}</pre>
          </div>
          <p>must be inside the root directory</p>
          <div class="container">
            <pre class="bg-dark text-white rounded p-2">${questionsPath}</pre>
          </div>
        `,
      });
    }

    validateQidNesting(qid, existingQids);

    if (this.template_source !== 'empty' && this.template_qid) {
      const sourceQuestionsPath =
        this.template_source === 'course'
          ? questionsPath
          : path.join(EXAMPLE_COURSE_PATH, 'questions');
      const fromPath = path.join(sourceQuestionsPath, this.template_qid);

      // Ensure that the template_qid folder path is fully contained in the source course questions directory
      if (!contains(sourceQuestionsPath, fromPath)) {
        throw new AugmentedError('Invalid folder path', {
          info: html`
            <p>The path of the template question folder</p>
            <div class="container">
              <pre class="bg-dark text-white rounded p-2">${fromPath}</pre>
            </div>
            <p>must be inside the root directory</p>
            <div class="container">
              <pre class="bg-dark text-white rounded p-2">${sourceQuestionsPath}</pre>
            </div>
          `,
        });
      }

      debug(`Copy question from ${fromPath} to ${newQuestionPath}`);

      const sourceRoot = this.template_source === 'course' ? this.course.path : EXAMPLE_COURSE_PATH;
      await copyContainedCoursePath(sourceRoot, fromPath, newQuestionPath, {
        newDirectory: true,
        // When copying from example course templates, skip README.md files at the root.
        // They are specific to the template and will quickly drift from the copied question.
        skipReadme: this.template_source === 'example' && this.template_qid.startsWith('template/'),
      });

      debug('Read info.json');
      const infoJson = await readCourseJson(sourceRoot, path.join(fromPath, 'info.json'));

      debug('Write info.json with the new title and uuid');
      infoJson.title = this.title;
      infoJson.uuid = this.uuid;

      // Reset the topic.
      infoJson.topic = 'Default';

      // Delete values that might not make sense in the target course.
      delete infoJson.tags;
      delete infoJson.shareSourcePublicly;
      delete infoJson.sharingSets;
      delete infoJson.sharePublicly;

      const formattedJson = await formatJsonWithPrettier(JSON.stringify(infoJson));

      await writeCopiedMetadataFile(
        this.course.path,
        path.join(newQuestionPath, 'info.json'),
        formattedJson,
      );
    } else {
      debug(`Create an empty question at ${newQuestionPath}`);

      const newQuestionInfoFilePath = path.join(newQuestionPath, 'info.json');
      const newQuestionHtmlFilePath = path.join(newQuestionPath, 'question.html');
      const newQuestionScriptFilePath = path.join(newQuestionPath, 'server.py');

      const data = {
        uuid: this.uuid,
        title,
        topic: 'Default',
        type: 'v3',
      };

      const formattedJson = await formatJsonWithPrettier(JSON.stringify(data));

      await fs.ensureDir(path.dirname(newQuestionPath));
      await fs.mkdir(newQuestionPath);
      await fs.writeFile(newQuestionInfoFilePath, formattedJson);
      await fs.ensureFile(newQuestionHtmlFilePath);
      await fs.ensureFile(newQuestionScriptFilePath);
    }

    if (this.files != null) {
      debug('Remove template files when file texts provided');
      await fs.remove(path.join(newQuestionPath, 'question.html'));
      await fs.remove(path.join(newQuestionPath, 'server.py'));

      if ('info.json' in this.files) {
        await fs.remove(path.join(newQuestionPath, 'info.json'));
      }

      debug('Load files from text');
      for (const file of Object.keys(this.files)) {
        const newPath = path.join(newQuestionPath, file);

        // Ensure that files are fully contained in the question directory.
        if (contains(newQuestionPath, newPath)) {
          const resolvedNewPath = await resolveCoursePath(newQuestionPath, newPath);
          await fs.writeFile(resolvedNewPath, this.files[file]);
        } else {
          throw new AugmentedError('Invalid file path', {
            info: html`
              <p>The path of the file to add</p>
              <div class="container">
                <pre class="bg-dark text-white rounded p-2">${newPath}</pre>
              </div>
              <p>must be inside the root directory</p>
              <div class="container">
                <pre class="bg-dark text-white rounded p-2">${newQuestionPath}</pre>
              </div>
            `,
          });
        }
      }
    }
    return {
      pathsToAdd: [newQuestionPath],
      commitMessage: `add question ${qid}`,
    };
  }
}

export class QuestionModifyEditor extends Editor {
  private question: Question;
  private files: Record<string, string | null>;

  constructor(
    params: BaseEditorOptions<{ question: Question }> & {
      files: Record<string, string | null>;
    },
  ) {
    const {
      locals: { question },
      files,
    } = params;

    super({
      ...params,
      description: `Modify question ${question.qid}`,
    });

    this.question = question;
    this.files = files;
  }

  async write() {
    assert(this.question.qid, 'question.qid is required');

    const questionPath = await resolveCoursePath(this.course.path, 'questions', this.question.qid);

    // Validate that all file paths stay inside the question and course directories.
    const files: { resolvedPath: string; contents: string | null }[] = [];
    for (const [filePath, contents] of Object.entries(this.files)) {
      if (!contains(questionPath, filePath)) {
        throw new Error(`Invalid file path: ${filePath}`);
      }
      const fullPath = path.join(questionPath, filePath);
      const resolvedPath =
        contents === null
          ? await resolveCourseEntry(this.course.path, fullPath)
          : await resolveCoursePath(this.course.path, fullPath);
      files.push({ resolvedPath, contents });
    }

    // Note that we deliberately only modify files that were provided. We don't
    // try to delete "excess" files that aren't in the `files` object because the
    // user might have added extra files of their own, e.g. in the `tests` or
    // `clientFilesQuestion` directory. We don't want to remove them, and we also
    // don't want to mandate that the caller must always read all existing files
    // and provide them in the `files` object.
    for (const { resolvedPath, contents } of files) {
      if (contents === null) {
        await fs.remove(resolvedPath);
      } else {
        await fs.writeFile(resolvedPath, b64DecodeUnicode(contents));
      }
    }

    return {
      pathsToAdd: [
        questionPath,
        ...files.map((file) => file.resolvedPath).filter((file) => !contains(questionPath, file)),
      ],
      commitMessage: this.description,
    };
  }
}

export class QuestionIdentityChangedError extends HttpStatusError {
  constructor(qid: string) {
    super(
      409,
      `Question "${qid}" changed identity. Use Pull from remote, then review your selection before deleting.`,
    );
  }
}

export class QuestionDeleteEditor extends Editor {
  private questions: Question[];
  private readonly selectedRevision: string | null;

  constructor(params: BaseEditorOptions & { questions: Question | Question[] }) {
    let questions: Question[];

    if (Array.isArray(params.questions)) {
      questions = params.questions;
    } else {
      questions = [params.questions];
    }

    super({
      ...params,
      description:
        questions.length === 1
          ? `Delete question ${questions[0].qid}`
          : `Delete questions ${questions.map((x) => x.qid).join(', ')}`,
    });

    this.questions = questions;
    this.selectedRevision = params.locals.course.commit_hash;
  }

  async write() {
    debug('QuestionDeleteEditor: write()');

    const pathsToAdd: string[] = [];
    const qidsToRemove = qidsToRemoveForQuestions(this.questions);

    if (config.fileEditorUseGit) {
      for (const { qid, uuid } of this.questions) {
        assert(qid, 'question.qid is required');
        const directory = path.join('questions', qid);
        if (uuid) {
          const info = await courseDB.loadInfoFile({
            coursePath: this.course.path,
            filePath: path.join(directory, 'info.json'),
            tolerateMissing: true,
          });
          if (info?.uuid?.toLowerCase() === uuid.toLowerCase()) continue;
        } else if (this.selectedRevision) {
          // A diagnostic question has no unique UUID. Its Git tree must still match
          // the selection, including any children that deleting this directory would remove.
          const revisions = [this.selectedRevision, 'HEAD'].map((ref) => `${ref}:./${directory}`);
          const { exitCode } = await execa(
            'git',
            ['diff', '--quiet', '--no-ext-diff', '--ignore-submodules=none', ...revisions, '--'],
            {
              cwd: this.course.path,
              reject: false,
            },
          );
          if (exitCode === 0) continue;
        }
        throw new QuestionIdentityChangedError(qid);
      }
    }

    // Assessment files are rewritten under this course's repository path, so
    // shared-question references from other courses must be ignored here.
    const referencingAssessments = await selectAssessmentsReferencingQuestions({
      course_id: this.course.id,
      question_ids: this.questions.map((q) => q.id),
    });

    for (const referenced of referencingAssessments) {
      const infoPath = path.join(
        this.course.path,
        'courseInstances',
        referenced.course_instance_short_name,
        'assessments',
        referenced.assessment_short_name,
        'infoAssessment.json',
      );
      let formattedJson: string;
      try {
        const infoJson = (await fs.readJson(infoPath)) as AssessmentJsonInput;
        const { assessment: updatedInfoJson } = removeQidsFromAssessment(infoJson, qidsToRemove);
        formattedJson = await formatJsonWithPrettier(JSON.stringify(updatedInfoJson));
      } catch (err) {
        if (err instanceof AugmentedError) throw err;
        throw new AugmentedError(`Unable to rewrite ${infoPath} while deleting questions.`, {
          cause: err,
        });
      }
      await fs.writeFile(infoPath, formattedJson);
      pathsToAdd.push(infoPath);
    }

    const questionPaths = await Promise.all(
      this.questions.map(async (question) => {
        // This shouldn't happen in practice; this is just to satisfy TypeScript.
        assert(question.qid, 'question.qid is required');
        const questionPath = await resolveCourseEntry(
          this.course.path,
          path.join(this.course.path, 'questions', question.qid),
        );
        return { qid: question.qid, questionPath };
      }),
    );

    for (const { qid, questionPath } of questionPaths) {
      await fs.remove(questionPath);
      await this.removeEmptyPrecedingSubfolders(path.join(this.course.path, 'questions'), qid);
      pathsToAdd.push(questionPath);
    }

    return {
      pathsToAdd,
      deletedQuestions: this.questions.map(({ id, qid, uuid }) => ({ id, qid, uuid })),
      commitMessage:
        this.questions.length === 1
          ? `delete question ${this.questions[0].qid}`
          : `delete questions (${this.questions.map((x) => x.qid).join(', ')})`,
    };
  }
}

export class QuestionRenameEditor extends Editor {
  private qid_new: string;
  private title_new: string | undefined;
  private question: Question;

  constructor(
    params: BaseEditorOptions<{ question: Question }> & { qid_new: string; title_new?: string },
  ) {
    const {
      locals: { question },
      qid_new,
      title_new,
    } = params;

    super({
      ...params,
      description: `Rename question ${question.qid}`,
    });

    this.qid_new = qid_new;
    this.title_new = title_new;
    this.question = question;
  }

  private async moveQuestion({
    oldPath,
    newPath,
    existingQid,
    questionsPath,
  }: {
    oldPath: string;
    newPath: string;
    existingQid: string;
    questionsPath: string;
  }) {
    const pathsToAdd: string[] = [];

    debug(`Move files from ${oldPath} to ${newPath}`);
    await fs.move(oldPath, newPath, { overwrite: false });
    await this.removeEmptyPrecedingSubfolders(questionsPath, existingQid);

    pathsToAdd.push(oldPath, newPath);

    debug(
      `Find all assessments (in this course's course instances) that contain ${this.question.qid}`,
    );
    const assessments = await selectAssessmentsReferencingQuestions({
      course_id: this.course.id,
      question_ids: [this.question.id],
    });

    debug(
      `For each assessment, read/write infoAssessment.json to replace ${this.question.qid} with ${this.qid_new}`,
    );
    for (const assessment of assessments) {
      const infoPath = path.join(
        this.course.path,
        'courseInstances',
        assessment.course_instance_short_name,
        'assessments',
        assessment.assessment_short_name,
        'infoAssessment.json',
      );
      pathsToAdd.push(infoPath);

      debug(`Read ${infoPath}`);
      const infoJson = (await fs.readJson(infoPath)) as AssessmentJsonInput;

      debug(`Find/replace QID in ${infoPath}`);
      const { assessment: updatedInfoJson, renamedCount } = renameQidInAssessment(
        infoJson,
        existingQid,
        this.qid_new,
      );
      if (renamedCount === 0) {
        logger.info(`Should have but did not find ${existingQid} in ${infoPath}`);
      }
      debug(`Write ${infoPath}`);
      const formattedJson = await formatJsonWithPrettier(JSON.stringify(updatedInfoJson));
      await fs.writeFile(infoPath, formattedJson);
    }

    return pathsToAdd;
  }

  async write() {
    assert(this.question.qid, 'question.qid is required');

    debug('QuestionRenameEditor: write()');

    const questionsPath = path.join(this.course.path, 'questions');
    const oldPath = path.join(questionsPath, this.question.qid);
    const newPath = path.join(questionsPath, this.qid_new);

    const qidChanging = oldPath !== newPath;

    // Skip editing if neither the QID nor the title is changing.
    if (!qidChanging && !this.title_new) return null;

    // Ensure that the updated question folder path is fully contained in the questions directory
    if (qidChanging && !contains(questionsPath, newPath)) {
      throw new AugmentedError('Invalid folder path', {
        info: html`
          <p>The updated path of the question folder</p>
          <div class="container">
            <pre class="bg-dark text-white rounded p-2">${newPath}</pre>
          </div>
          <p>must be inside the root directory</p>
          <div class="container">
            <pre class="bg-dark text-white rounded p-2">${questionsPath}</pre>
          </div>
        `,
      });
    }

    if (qidChanging) {
      const existingQids = await discoverInfoDirs(questionsPath, 'info.json');
      validateQidNesting(this.qid_new, existingQids, this.question.qid);
    }

    const pathsToAdd: string[] = [];

    if (qidChanging) {
      pathsToAdd.push(
        ...(await this.moveQuestion({
          oldPath,
          newPath,
          questionsPath,
          existingQid: this.question.qid,
        })),
      );
    }

    // Update the question title in info.json if a new title was provided.
    if (this.title_new) {
      // Use the new path if QID changed, otherwise use the old path.
      const questionPath = qidChanging ? newPath : oldPath;
      const questionInfoPath = await resolveCoursePath(
        this.course.path,
        path.join(questionPath, 'info.json'),
      );

      debug(`Read ${questionInfoPath}`);
      const questionInfoJson: any = await readCourseJson(this.course.path, questionInfoPath);

      debug(`Update title in ${questionInfoPath}`);
      questionInfoJson.title = this.title_new;

      const formattedQuestionInfoJson = await formatJsonWithPrettier(
        JSON.stringify(questionInfoJson),
      );
      await fs.writeFile(questionInfoPath, formattedQuestionInfoJson);

      // Renaming stages the entire question directory, including info.json.
      if (!qidChanging || !contains(newPath, questionInfoPath)) {
        pathsToAdd.push(questionInfoPath);
      }
    }

    const commitMessage = run(() => {
      if (qidChanging) {
        return `rename question ${this.question.qid} to ${this.qid_new}`;
      }

      return `update title of question ${this.question.qid}`;
    });

    return {
      pathsToAdd,
      commitMessage,
    };
  }
}

/**
 * Walks every `infoAssessment.json` on disk under the course's course instances
 * and applies `transform` to each parsed file. We inspect the disk rather than
 * querying the database because the course may be in a state where what's on
 * disk hasn't been synced to the database yet.
 *
 * `transform` returns `true` when it modified the contents, in which case the
 * file is rewritten and its path returned. `contents` is `unknown` because a
 * repo can hold JSON that doesn't match our schema, so each `transform` must
 * check its shape.
 */
async function rewriteAssessmentInfoFiles(
  course: Course,
  transform: (contents: unknown) => boolean,
): Promise<string[]> {
  const pathsToAdd: string[] = [];

  const courseInstancesPath = path.join(course.path, 'courseInstances');
  const courseInstanceDirs = await discoverInfoDirs(courseInstancesPath, 'infoCourseInstance.json');

  for (const courseInstanceDir of courseInstanceDirs) {
    const assessmentsPath = path.join(courseInstancesPath, courseInstanceDir, 'assessments');
    const assessmentDirs = await discoverInfoDirs(assessmentsPath, 'infoAssessment.json');

    for (const assessmentDir of assessmentDirs) {
      const infoPath = path.join(assessmentsPath, assessmentDir, 'infoAssessment.json');

      const infoJson: unknown = await fs.readJson(infoPath);
      if (!transform(infoJson)) continue;

      const formattedJson = await formatJsonWithPrettier(JSON.stringify(infoJson));
      await fs.writeFile(infoPath, formattedJson);
      pathsToAdd.push(infoPath);
    }
  }

  return pathsToAdd;
}

/**
 * This rename editor renames assessment sets referenced by assessments.
 *
 * It applies all renames in a single pass keyed on each file's original
 * on-disk `set` value, so swaps (rename A to B and B to A) and chains rewrite
 * every file exactly once based on its starting value rather than cascading.
 *
 * It does not rename the assessment set at the course level (infoCourse.json).
 */
export class AssessmentSetRenameEditor extends Editor {
  private renames: { oldName: string; newName: string }[];

  constructor(
    params: BaseEditorOptions & {
      renames: { oldName: string; newName: string }[];
    },
  ) {
    super({ ...params, description: 'Update assessment sets' });
    this.renames = params.renames.filter((rename) => rename.oldName !== rename.newName);
  }

  async write() {
    debug('AssessmentSetRenameEditor: write()');

    const newNameByOldName = new Map(this.renames.map((r) => [r.oldName, r.newName]));

    const pathsToAdd = await rewriteAssessmentInfoFiles(this.course, (contents) => {
      if (contents === null || typeof contents !== 'object') return false;
      const json = contents as Record<string, unknown>;
      if (typeof json.set !== 'string') return false;
      const newName = newNameByOldName.get(json.set);
      if (newName === undefined) return false;
      json.set = newName;
      return true;
    });

    if (pathsToAdd.length === 0) return null;

    return {
      pathsToAdd,
      commitMessage: this.description,
    };
  }
}

/**
 * Rewrites the `module` field of `infoAssessment.json` files that reference a
 * renamed module. A string `newName` renames the reference; a null `newName`
 * removes the field entirely, so the assessments fall back to the implicit
 * "Default" module that sync always creates.
 *
 * Like {@link AssessmentSetRenameEditor}, all renames are applied in a single
 * pass keyed on each file's original on-disk `module` value, so swaps and
 * chains rewrite every file exactly once based on its starting value.
 *
 * It does not change the module at the course level (infoCourse.json).
 */
export class AssessmentModuleRenameEditor extends Editor {
  private renames: { oldName: string; newName: string | null }[];

  constructor(
    params: BaseEditorOptions & {
      renames: { oldName: string; newName: string | null }[];
    },
  ) {
    super({ ...params, description: 'Update assessment modules' });
    this.renames = params.renames.filter((rename) => rename.oldName !== rename.newName);
  }

  async write() {
    debug('AssessmentModuleRenameEditor: write()');

    const newNameByOldName = new Map(this.renames.map((r) => [r.oldName, r.newName]));

    const pathsToAdd = await rewriteAssessmentInfoFiles(this.course, (contents) => {
      if (contents === null || typeof contents !== 'object') return false;
      const json = contents as Record<string, unknown>;
      if (typeof json.module !== 'string' || !newNameByOldName.has(json.module)) return false;
      const newName = newNameByOldName.get(json.module) ?? null;
      if (newName === null) {
        delete json.module;
      } else {
        json.module = newName;
      }
      return true;
    });

    if (pathsToAdd.length === 0) return null;

    return {
      pathsToAdd,
      commitMessage: this.description,
    };
  }
}

export class QuestionCopyEditor extends Editor {
  private from_course: Course;
  private from_course_label: string;
  private from_qid: string;
  private from_path: string;
  private is_transfer: boolean;

  public readonly uuid: string;

  constructor(
    params: BaseEditorOptions & {
      from_course: Course;
      from_qid: string;
      from_path: string;
      is_transfer: boolean;
    },
  ) {
    const { from_qid, from_course, from_path, is_transfer } = params;

    const from_course_label =
      from_course.short_name == null ? 'unknown course' : `course ${from_course.short_name}`;

    super({
      ...params,
      description: `Copy question ${from_qid}${is_transfer ? ` from ${from_course_label}` : ''}`,
    });

    this.from_course = from_course;
    this.from_course_label = from_course_label;
    this.from_qid = from_qid;
    this.from_path = from_path;
    this.is_transfer = is_transfer;

    this.uuid = crypto.randomUUID();
  }

  async write() {
    debug('QuestionCopyEditor: write()');

    const { questionPath, qid } = await copyQuestion({
      course: this.course,
      from_course: this.from_course,
      from_path: this.from_path,
      from_qid: this.from_qid,
      uuid: this.uuid,
      existingTitles: await selectQuestionTitlesForCourse(this.course),
      existingQids: await discoverInfoDirs(path.join(this.course.path, 'questions'), 'info.json'),
    });

    return {
      pathsToAdd: [questionPath],
      commitMessage: `copy question ${this.from_qid}${this.is_transfer ? ` (from ${this.from_course_label})` : ''} to ${qid}`,
    };
  }
}

async function selectQuestionTitlesForCourse(course: Course): Promise<string[]> {
  return await sqldb.queryScalars(
    sql.select_question_titles_for_course,
    { course_id: course.id },
    z.string(),
  );
}

async function selectQuestionUuidsForCourse(course: Course): Promise<string[]> {
  return await sqldb.queryScalars(
    sql.select_question_uuids_for_course,
    { course_id: course.id },
    z.string(),
  );
}

async function copyQuestion({
  course,
  from_course,
  from_path,
  from_qid,
  source_qid = from_qid,
  uuid,
  existingTitles: oldLongNames,
  existingQids: oldShortNames,
}: {
  course: Course | StaffCourse;
  from_course: Course | StaffCourse;
  from_path: string;
  from_qid: string;
  source_qid?: string;
  uuid: string;
  existingTitles: string[];
  existingQids: string[];
}): Promise<{ questionPath: string; qid: string }> {
  const questionsPath = path.join(course.path, 'questions');

  const isCrossCourse = !idsEqual(course.id, from_course.id);
  const rawSourceRoot = contains(from_course.path, from_path) ? from_course.path : from_path;
  const resolvedFromPath = await resolveCoursePath(rawSourceRoot, from_path);
  const sourceRoot = isCrossCourse ? resolvedFromPath : rawSourceRoot;
  debug('Get title of question that is being copied');
  const sourceInfoJson = await readCourseJson(sourceRoot, path.join(resolvedFromPath, 'info.json'));
  const from_title = sourceInfoJson.title || 'Empty Title';

  debug('Generate qid and title');
  let qid = from_qid;
  let questionTitle = from_title;
  if (oldShortNames.includes(from_qid) || oldLongNames.includes(from_title)) {
    const names = getNamesForCopy(from_qid, oldShortNames, from_title, oldLongNames);
    qid = names.shortName;
    questionTitle = names.longName;
  }
  const questionPath = await resolveCourseEntry(course.path, path.join(questionsPath, qid));

  validateQidNesting(qid, oldShortNames);

  debug(`Copy question from ${resolvedFromPath} to ${questionPath}`);

  await copyContainedCoursePath(sourceRoot, resolvedFromPath, questionPath, {
    newDirectory: true,
    dereference: isCrossCourse || rawSourceRoot !== course.path,
    // When copying from example course templates, skip README.md files at the root.
    // They are specific to the template and will quickly drift from the copied question.
    skipReadme: from_course.path === EXAMPLE_COURSE_PATH && from_qid.startsWith('template/'),
  });

  const infoJson = { ...sourceInfoJson };

  debug('Write info.json with new title and uuid');
  infoJson.title = questionTitle;
  infoJson.uuid = uuid;

  if (!idsEqual(course.id, from_course.id)) {
    infoJson.copiedFrom = `${from_course.uuid}/${sourceInfoJson.uuid}/${source_qid}`;
    delete infoJson.authors;
  }

  // When transferring a question from an example/template course, drop the tags. They
  // are likely undesirable in the template course.
  if (course.example_course || course.template_course) {
    delete infoJson.tags;
  }

  // We do not want to preserve sharing settings when copying a question to another course
  delete infoJson.sharingSets;
  delete infoJson.sharePublicly;
  delete infoJson.shareSourcePublicly;

  const formattedJson = await formatJsonWithPrettier(JSON.stringify(infoJson));
  await writeCopiedMetadataFile(course.path, path.join(questionPath, 'info.json'), formattedJson);
  return { questionPath, qid };
}

export class FileDeleteEditor extends Editor {
  private container: { rootPath: string; invalidRootPaths: string[] };
  private deletePath: string;

  constructor(
    params: BaseEditorOptions & {
      container: { rootPath: string; invalidRootPaths: string[] };
      deletePath: string;
    },
  ) {
    const {
      locals: { course },
      container,
      deletePath,
    } = params;

    let prefix = '';
    if (course.path !== container.rootPath) {
      prefix = `${path.basename(container.rootPath)}: `;
    }

    super({
      ...params,
      description: `${prefix}Delete ${path.relative(container.rootPath, deletePath)}`,
    });

    this.container = container;
    this.deletePath = deletePath;
  }

  assertCanEdit() {
    if (!contains(this.container.rootPath, this.deletePath)) {
      throw new AugmentedError('Invalid file path', {
        info: html`
          <p>The path of the file to delete</p>
          <div class="container">
            <pre class="bg-dark text-white rounded p-2">${this.deletePath}</pre>
          </div>
          <p>must be inside the root directory</p>
          <div class="container">
            <pre class="bg-dark text-white rounded p-2">${this.container.rootPath}</pre>
          </div>
        `,
      });
    }

    const found = this.container.invalidRootPaths.find((invalidRootPath) =>
      contains(invalidRootPath, this.deletePath),
    );
    if (found) {
      throw new AugmentedError('Invalid file path', {
        info: html`
          <p>The path of the file to delete</p>
          <div class="container">
            <pre class="bg-dark text-white rounded p-2">${this.deletePath}</pre>
          </div>
          <p>must <em>not</em> be inside the directory</p>
          <div class="container"><pre class="bg-dark text-white rounded p-2">${found}</pre></div>
        `,
      });
    }

    super.assertCanEdit();
  }

  async write() {
    debug('FileDeleteEditor: write()');
    const deletePath = await resolveCourseEntry(this.course.path, this.deletePath);
    // This will silently do nothing if deletePath no longer exists.
    await fs.remove(deletePath);

    return {
      pathsToAdd: [deletePath],
      commitMessage: this.description,
    };
  }
}

export class FileRenameEditor extends Editor {
  private container: { rootPath: string; invalidRootPaths: string[] };
  private oldPath: string;
  private newPath: string;

  constructor(
    params: BaseEditorOptions & {
      container: { rootPath: string; invalidRootPaths: string[] };
      oldPath: string;
      newPath: string;
    },
  ) {
    const {
      locals: { course },
      container,
      oldPath,
      newPath,
    } = params;

    let prefix = '';
    if (course.path !== container.rootPath) {
      prefix = `${path.basename(container.rootPath)}: `;
    }

    const relativeOldPath = path.relative(container.rootPath, oldPath);
    const relativeNewPath = path.relative(container.rootPath, newPath);

    super({
      ...params,
      description: `${prefix}Rename ${relativeOldPath} to ${relativeNewPath}`,
    });

    this.container = container;
    this.oldPath = oldPath;
    this.newPath = newPath;
  }

  assertCanEdit() {
    debug('FileRenameEditor: canEdit()');
    if (!contains(this.container.rootPath, this.oldPath)) {
      throw new AugmentedError('Invalid file path', {
        info: html`
          <p>The file's old path</p>
          <div class="container">
            <pre class="bg-dark text-white rounded p-2">${this.oldPath}</pre>
          </div>
          <p>must be inside the root directory</p>
          <div class="container">
            <pre class="bg-dark text-white rounded p-2">${this.container.rootPath}</pre>
          </div>
        `,
      });
    }

    if (!contains(this.container.rootPath, this.newPath)) {
      throw new AugmentedError('Invalid file path', {
        info: html`
          <p>The file's new path</p>
          <div class="container">
            <pre class="bg-dark text-white rounded p-2">${this.newPath}</pre>
          </div>
          <p>must be inside the root directory</p>
          <div class="container">
            <pre class="bg-dark text-white rounded p-2">${this.container.rootPath}</pre>
          </div>
        `,
      });
    }

    let found;

    found = this.container.invalidRootPaths.find((invalidRootPath) =>
      contains(invalidRootPath, this.oldPath),
    );
    if (found) {
      throw new AugmentedError('Invalid file path', {
        info: html`
          <p>The file's old path</p>
          <div class="container">
            <pre class="bg-dark text-white rounded p-2">${this.oldPath}</pre>
          </div>
          <p>must <em>not</em> be inside the directory</p>
          <div class="container"><pre class="bg-dark text-white rounded p-2">${found}</pre></div>
        `,
      });
    }

    found = this.container.invalidRootPaths.find((invalidRootPath) =>
      contains(invalidRootPath, this.newPath),
    );
    if (found) {
      throw new AugmentedError('Invalid file path', {
        info: html`
          <p>The file's new path</p>
          <div class="container">
            <pre class="bg-dark text-white rounded p-2">${this.newPath}</pre>
          </div>
          <p>must <em>not</em> be inside the directory</p>
          <div class="container"><pre class="bg-dark text-white rounded p-2">${found}</pre></div>
        `,
      });
    }

    super.assertCanEdit();
  }

  async write() {
    debug('FileRenameEditor: write()');
    const oldPath = await resolveCourseEntry(this.course.path, this.oldPath);
    const newPath = await resolveCourseEntry(this.course.path, this.newPath);

    debug('ensure path exists');
    await fs.ensureDir(path.dirname(newPath));

    debug('rename file');
    await fs.rename(oldPath, newPath);

    return {
      pathsToAdd: [oldPath, newPath],
      commitMessage: this.description,
    };
  }
}

export class FileUploadEditor extends Editor {
  private container: { rootPath: string; invalidRootPaths: string[] };
  private files: Record<string, Buffer>;

  constructor(
    params: BaseEditorOptions & {
      container: { rootPath: string; invalidRootPaths: string[] };
      files: Record<string, Buffer>;
    },
  ) {
    const {
      locals: { course },
      container,
      files,
    } = params;

    let prefix = '';
    if (course.path !== container.rootPath) {
      prefix = `${path.basename(container.rootPath)}: `;
    }

    const description = `${prefix}Upload ${Object.keys(files)
      .slice(0, 3)
      .map((filePath) => path.relative(container.rootPath, filePath))
      .join(
        ', ',
      )}${Object.keys(files).length > 3 ? ` and ${Object.keys(files).length - 3} more` : ''}`;
    super({ ...params, description });

    this.container = container;
    this.files = files;
  }

  async fileContentModified(filePath: string, newContents: Buffer) {
    debug('look for old contents');
    let oldContents;
    try {
      oldContents = await fs.readFile(filePath);
    } catch (err: any) {
      if (err.code === 'ENOENT') {
        debug('no old contents, so continue with upload');
        return true;
      }

      throw err;
    }

    debug('compare old contents and new contents');
    if (oldContents.equals(newContents)) {
      debug('new contents are the same as old contents, so skip this upload');
      return false;
    } else {
      debug('new contents are different from old contents, so continue with upload');
      return true;
    }
  }

  assertCanEdit() {
    for (const [filePath, fileContents] of Object.entries(this.files)) {
      if (!contains(this.container.rootPath, filePath)) {
        throw new AugmentedError('Invalid file path', {
          info: html`
            <p>The file path</p>
            <div class="container">
              <pre class="bg-dark text-white rounded p-2">${filePath}</pre>
            </div>
            <p>must be inside the root directory</p>
            <div class="container">
              <pre class="bg-dark text-white rounded p-2">${this.container.rootPath}</pre>
            </div>
          `,
        });
      }

      const found = this.container.invalidRootPaths.find((invalidRootPath) =>
        contains(invalidRootPath, filePath),
      );
      if (found) {
        throw new AugmentedError('Invalid file path', {
          info: html`
            <p>The file path</p>
            <div class="container">
              <pre class="bg-dark text-white rounded p-2">${filePath}</pre>
            </div>
            <p>must <em>not</em> be inside the directory</p>
            <div class="container"><pre class="bg-dark text-white rounded p-2">${found}</pre></div>
          `,
        });
      }

      // Metadata lives at the container root; descendants are ordinary assets.
      if (path.dirname(filePath) !== this.container.rootPath) continue;
      const relativePath = path.relative(this.course.path, filePath);
      if (getDetailsForFile(relativePath).type === FileType.File) continue;

      try {
        // Preserve a BOM so JSON.parse rejects it, matching course sync.
        const contents = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
          fileContents,
        );
        const parsed: unknown = JSON.parse(contents);
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
          throw new Error('Expected a JSON object');
        }
      } catch {
        throw new HttpStatusError(
          400,
          `Cannot upload ${relativePath}: PrairieLearn metadata files must contain a valid UTF-8 JSON object.`,
        );
      }
    }

    super.assertCanEdit();
  }

  async write() {
    debug('FileUploadEditor: write()');

    const uploads: [string, Buffer][] = [];
    for (const [filePath, fileContents] of Object.entries(this.files)) {
      uploads.push([await resolveCoursePath(this.course.path, filePath), fileContents]);
    }

    const pathsToAdd: string[] = [];

    for (const [filePath, fileContents] of uploads) {
      // If the content is the same as what's already on disk, then we can skip writing it to reduce impact on git history.
      if (await this.fileContentModified(filePath, fileContents)) {
        debug('ensure path exists');
        await fs.ensureDir(path.dirname(filePath));

        debug('write file');
        await fs.writeFile(filePath, fileContents);
        pathsToAdd.push(filePath);
      }
    }

    // If all uploaded files are the same as what's already on disk, then we can
    // skip creating a new commit since there are effectively no changes.
    if (pathsToAdd.length === 0) return null;
    return { pathsToAdd, commitMessage: this.description };
  }
}

export class FileModifyEditor extends Editor {
  // Naming convention for contents and hashes in FileModifyEditor:
  //
  //    xyzContentsUTF - contents of xyz file as utf8
  //
  //    xyzContents - contents of xyz file as utf8 that is base64-encoded
  //
  //    xyzHash - hash of contents of xyz file as utf8 that is base64-encoded
  //
  // The base64 encoding and its corresponding hash are used by the file editor.
  // If this weren't the case, then we wouldn't use it here either. For example,
  // FileUploadEditor - which is used by the file browser - doesn't require any
  // base64 encoding. In that case, contents/hashes are just utf8.

  private container: { rootPath: string; invalidRootPaths: string[] };
  private filePath: string;
  private editContents: string;
  private origHash: string;

  constructor(
    params: BaseEditorOptions & {
      container: { rootPath: string; invalidRootPaths: string[] };
      filePath: string;
      editContents: string;
      origHash: string;
    },
  ) {
    const {
      locals: { course },
      container,
      filePath,
      editContents,
      origHash,
    } = params;

    let prefix = '';
    if (course.path !== container.rootPath) {
      prefix = `${path.basename(container.rootPath)}: `;
    }

    super({
      ...params,
      description: `${prefix}Modify ${path.relative(container.rootPath, filePath)}`,
    });

    this.container = container;
    this.filePath = filePath;
    this.editContents = editContents;
    this.origHash = origHash;
  }

  shouldEdit() {
    debug('get hash of edit contents');
    const editHash = computeEncodedFileContentHash(this.editContents);
    debug('editHash: ' + editHash);
    debug('origHash: ' + this.origHash);
    if (this.origHash === editHash) {
      debug('edit contents are the same as orig contents, so abort');
      return false;
    } else {
      debug('edit contents are different from orig contents, so continue');
      return true;
    }
  }

  assertCanEdit() {
    if (!contains(this.container.rootPath, this.filePath)) {
      throw new AugmentedError('Invalid file path', {
        info: html`
          <p>The file path</p>
          <div class="container">
            <pre class="bg-dark text-white rounded p-2">${this.filePath}</pre>
          </div>
          <p>must be inside the root directory</p>
          <div class="container">
            <pre class="bg-dark text-white rounded p-2">${this.container.rootPath}</pre>
          </div>
        `,
      });
    }

    const found = this.container.invalidRootPaths.find((invalidRootPath) =>
      contains(invalidRootPath, this.filePath),
    );
    if (found) {
      throw new AugmentedError('Invalid file path', {
        info: html`
          <p>The file path</p>
          <div class="container">
            <pre class="bg-dark text-white rounded p-2">${this.filePath}</pre>
          </div>
          <p>must <em>not</em> be inside the directory</p>
          <div class="container"><pre class="bg-dark text-white rounded p-2">${found}</pre></div>
        `,
      });
    }

    super.assertCanEdit();
  }

  async write() {
    debug('FileModifyEditor: write()');

    if (!this.shouldEdit()) return null;
    const filePath = await resolveCoursePath(this.course.path, this.filePath);

    debug('ensure path exists');
    await fs.ensureDir(path.dirname(filePath));

    debug('verify disk hash matches orig hash');
    const diskContentsUTF = await fs.readFile(filePath, 'utf8');
    const diskContents = b64EncodeUnicode(diskContentsUTF);
    const diskHash = computeEncodedFileContentHash(diskContents);
    if (this.origHash !== diskHash) {
      throw new Error('Another user made changes to the file you were editing.');
    }

    debug('write file');
    await fs.writeFile(filePath, b64DecodeUnicode(this.editContents));

    return {
      pathsToAdd: [filePath],
      commitMessage: this.description,
    };
  }
}

export class CourseInfoCreateEditor extends Editor {
  private infoJson: any;

  constructor(params: BaseEditorOptions & { infoJson: any }) {
    super({
      ...params,
      description: 'Create infoCourse.json',
    });

    this.infoJson = params.infoJson;
  }

  async write() {
    debug('CourseInfoEditor: write()');
    const infoPath = path.join(this.course.path, 'infoCourse.json');

    const formattedJson = await formatJsonWithPrettier(JSON.stringify(this.infoJson));

    // This will error if:
    // - this.course.path does not exist (use of writeFile)
    // - Creating a new file and infoPath does exist (use of 'wx')
    await fs.writeFile(infoPath, formattedJson, { flag: 'wx' });

    return {
      pathsToAdd: [infoPath],
      commitMessage: 'create infoCourse.json',
    };
  }
}

export class MultiEditor extends Editor {
  private editors: Editor[];

  constructor(params: BaseEditorOptions & { description: string }, editors: Editor[]) {
    super(params);

    this.editors = editors;
  }

  assertCanEdit() {
    // This should be handled automatically by the individual editors, but
    // we'll check it here just in case.
    super.assertCanEdit();

    for (const editor of this.editors) {
      editor.assertCanEdit();
    }
  }

  async write() {
    const pathsToAdd = new Set<string>();
    const commitMessages: string[] = [];
    const assessmentEdits: AssessmentLifecycle[] = [];

    let didChange = false;

    for (const editor of this.editors) {
      const result = await editor.write();
      if (result) {
        didChange = true;
        result.pathsToAdd.forEach((path) => pathsToAdd.add(path));
        commitMessages.push(result.commitMessage);
        if (result.assessmentLifecycle) assessmentEdits.push(result.assessmentLifecycle);
      }
    }

    if (!didChange) return null;

    return {
      pathsToAdd: Array.from(pathsToAdd),
      commitMessage: commitMessages.join('; '),
      assessmentLifecycle: assessmentEdits.length === 1 ? assessmentEdits[0] : undefined,
    };
  }
}

export type AssessmentToolsConfig = {
  name: string;
  label: string;
  enabled: boolean;
  type?: CalculatorType;
}[];

/** A single question to import, with all file contents as serialized data. */
export interface QtiImportQuestionData {
  directoryName: string;
  infoJson: Record<string, unknown>;
  questionHtml: string;
  serverPy?: string;
  /** Map of filename -> base64-encoded content. */
  clientFiles: Record<string, string>;
  /** Whether this question should overwrite an existing question directory. */
  overwrite?: boolean;
}

/** A single assessment to import, including its questions. */
export interface QtiImportAssessmentData {
  directoryName: string;
  infoJson: Record<string, unknown>;
  questions: QtiImportQuestionData[];
}

export class QtiImportEditor extends Editor {
  private course_instance: CourseInstance | null;
  private assessments: QtiImportAssessmentData[];
  private questions: QtiImportQuestionData[];

  constructor(
    params: BaseEditorOptions & {
      course_instance: CourseInstance | null;
      assessments: QtiImportAssessmentData[];
      questions?: QtiImportQuestionData[];
    },
  ) {
    const { course_instance } = params;
    super({
      ...params,
      description: course_instance
        ? `${course_instance.short_name}: Import QTI content`
        : 'Import QTI content',
    });
    this.course_instance = course_instance;
    this.assessments = params.assessments;
    this.questions = params.questions ?? [];
  }

  async write() {
    const courseInstanceDir = run(() => {
      if (!this.course_instance) return null;
      assert(this.course_instance.short_name, 'course_instance.short_name is required');
      return path.join(this.course.path, 'courseInstances', this.course_instance.short_name);
    });

    // If the course instance is publicly shared, imported assessments and
    // questions must also be marked as shared to avoid a sync error.
    const shareSourcePublicly = await run(async () => {
      if (!courseInstanceDir) return false;
      try {
        const ciConfig = JSON.parse(
          await fs.readFile(path.join(courseInstanceDir, 'infoCourseInstance.json'), 'utf-8'),
        );
        return ciConfig.shareSourcePublicly === true;
      } catch {
        // Config may not exist yet or may be malformed; default to not sharing.
        return false;
      }
    });

    const questionsBaseDir = path.join(this.course.path, 'questions');

    // Pre-validate all paths before writing anything to avoid partial state.
    const existingQids = await discoverInfoDirs(questionsBaseDir, 'info.json');
    const importedQids: string[] = [];
    const questionsByDirectoryName = new Map<string, QtiImportQuestionData>();
    for (const question of this.questions) {
      questionsByDirectoryName.set(question.directoryName, question);
    }
    for (const assessment of this.assessments) {
      for (const question of assessment.questions) {
        if (!questionsByDirectoryName.has(question.directoryName)) {
          questionsByDirectoryName.set(question.directoryName, question);
        }
      }
    }

    for (const question of questionsByDirectoryName.values()) {
      const qDir = path.join(questionsBaseDir, question.directoryName);
      if (!contains(questionsBaseDir, qDir)) {
        throw new AugmentedError('Invalid question folder path', {
          info: html`
            <p>The question folder path</p>
            <div class="container">
              <pre class="bg-dark text-white rounded p-2">${qDir}</pre>
            </div>
            <p>must be inside the questions directory</p>
            <div class="container">
              <pre class="bg-dark text-white rounded p-2">${questionsBaseDir}</pre>
            </div>
          `,
        });
      }
      // Validate that the new QID doesn't nest inside (or contain) an existing question.
      validateQidNesting(question.directoryName, [...existingQids, ...importedQids]);
      importedQids.push(question.directoryName);

      if (Object.keys(question.clientFiles).length > 0) {
        const cfDir = path.join(qDir, 'clientFilesQuestion');
        for (const name of Object.keys(question.clientFiles)) {
          const filePath = path.join(cfDir, name);
          if (!contains(cfDir, filePath)) {
            throw new AugmentedError('Invalid client file path', {
              info: html`
                <p>The client file path</p>
                <div class="container">
                  <pre class="bg-dark text-white rounded p-2">${filePath}</pre>
                </div>
                <p>must be inside the clientFilesQuestion directory</p>
                <div class="container">
                  <pre class="bg-dark text-white rounded p-2">${cfDir}</pre>
                </div>
              `,
            });
          }
        }
      }
    }

    const assessmentWrites = run(() => {
      if (this.assessments.length === 0) return [];
      // Assessments live under a course instance, so importing any requires one.
      assert(courseInstanceDir, 'A course instance is required to import assessments');
      const assessmentsBaseDir = path.join(courseInstanceDir, 'assessments');
      return this.assessments.map((assessment) => {
        const assessmentDir = path.join(assessmentsBaseDir, assessment.directoryName);
        if (!contains(assessmentsBaseDir, assessmentDir)) {
          throw new AugmentedError('Invalid assessment folder path', {
            info: html`
              <p>The assessment folder path</p>
              <div class="container">
                <pre class="bg-dark text-white rounded p-2">${assessmentDir}</pre>
              </div>
              <p>must be inside the assessments directory</p>
              <div class="container">
                <pre class="bg-dark text-white rounded p-2">${assessmentsBaseDir}</pre>
              </div>
            `,
          });
        }
        return { assessment, assessmentDir };
      });
    });

    const pathsToAdd: string[] = [];

    for (const question of questionsByDirectoryName.values()) {
      const qDir = path.join(questionsBaseDir, question.directoryName);

      // When overwriting, wipe the entire directory so stale artifacts
      // (e.g. a previous server.py or old clientFilesQuestion entries)
      // don't persist alongside the fresh import.
      if (question.overwrite && (await fs.pathExists(qDir))) {
        await fs.remove(qDir);
      }

      const qInfoJson = { ...question.infoJson };
      if (shareSourcePublicly) {
        qInfoJson.sharePublicly = true;
        qInfoJson.shareSourcePublicly = true;
      }
      const formattedInfoJson = await formatJsonWithPrettier(JSON.stringify(qInfoJson));
      await fs.outputFile(path.join(qDir, 'info.json'), formattedInfoJson);
      await fs.outputFile(path.join(qDir, 'question.html'), question.questionHtml);

      if (question.serverPy) {
        await fs.outputFile(path.join(qDir, 'server.py'), question.serverPy);
      }

      if (Object.keys(question.clientFiles).length > 0) {
        const cfDir = path.join(qDir, 'clientFilesQuestion');
        for (const [name, base64Content] of Object.entries(question.clientFiles)) {
          await fs.outputFile(path.join(cfDir, name), Buffer.from(base64Content, 'base64'));
        }
      }

      pathsToAdd.push(qDir);
    }

    for (const { assessment, assessmentDir } of assessmentWrites) {
      const aInfoJson = { ...assessment.infoJson };
      if (shareSourcePublicly) {
        aInfoJson.shareSourcePublicly = true;
      }
      const formattedAssessmentJson = await formatJsonWithPrettier(JSON.stringify(aInfoJson));
      await fs.outputFile(path.join(assessmentDir, 'infoAssessment.json'), formattedAssessmentJson);

      pathsToAdd.push(assessmentDir);
    }

    if (pathsToAdd.length === 0) return null;

    return {
      pathsToAdd,
      commitMessage: this.course_instance
        ? `${this.course_instance.short_name}: import QTI content`
        : 'import QTI content',
    };
  }
}

type PrepareJsonFileEditorResult<T extends Record<string, unknown>> =
  | {
      success: true;
      editor: FileModifyEditor;
      /** Hash of the scoped section after the write. */
      newHash: string;
      /** The JSON contents after `applyChanges` was applied. */
      jsonData: T;
    }
  | { success: false; reason: 'conflict' };

type SaveJsonFileResult<T extends Record<string, unknown>> =
  | {
      success: true;
      /** Hash of the scoped section after the write. */
      newHash: string;
      /** The JSON contents after `applyChanges` was applied. */
      jsonData: T;
    }
  | { success: false; reason: 'conflict' }
  | { success: false; reason: 'sync_failed'; jobSequenceId: string };

interface JsonFileEdit<T extends Record<string, unknown>> {
  applyChanges: (jsonContents: T) => T;
  jsonPath: string;
  conflictCheck: {
    origHash: string | null;
    /** The section of the JSON file to hash for conflict detection. */
    scope: (jsonContents: T) => object | object[];
  };
  locals: { authz_data: AuthzData; course: Course; user: User };
  container: { rootPath: string; invalidRootPaths: string[] };
}

/**
 * Prepares a `FileModifyEditor` for a JSON file edit: reads the file, runs
 * scoped conflict detection, applies the caller's mutation, formats the
 * result, and constructs the editor without executing it. Useful when the
 * edit needs to be bundled into a `MultiEditor` so it commits and syncs as
 * part of a larger atomic operation.
 */
export async function prepareJsonFileEditor<T extends Record<string, unknown>>({
  applyChanges,
  jsonPath,
  conflictCheck,
  locals,
  container,
}: JsonFileEdit<T>): Promise<PrepareJsonFileEditorResult<T>> {
  // Read file once for conflict check, content modification, and TOCTOU hash.
  const rawContents = await readCourseFile(locals.course.path, jsonPath);
  const fullFileHash = computeFileContentHash(rawContents);
  const jsonContents = JSON.parse(rawContents) as T;

  // Scoped conflict detection: hash only the section being edited.
  if (conflictCheck.origHash) {
    const currentHash = computeStableHash(conflictCheck.scope(jsonContents));
    if (currentHash !== conflictCheck.origHash) {
      return { success: false, reason: 'conflict' };
    }
  }

  const modifiedJsonContents = applyChanges(jsonContents);
  const formattedJson = await formatJsonWithPrettier(JSON.stringify(modifiedJsonContents));

  // Use the full-file hash for FileModifyEditor's TOCTOU safety net.
  const editor = new FileModifyEditor({
    locals,
    container,
    filePath: jsonPath,
    editContents: b64EncodeUnicode(formattedJson),
    origHash: fullFileHash,
  });

  const newHash = computeStableHash(conflictCheck.scope(modifiedJsonContents));
  return { success: true, editor, newHash, jsonData: modifiedJsonContents };
}

export async function saveJsonFile<T extends Record<string, unknown>>(
  args: JsonFileEdit<T>,
  options?: Parameters<Editor['executeWithServerJob']>[1],
): Promise<SaveJsonFileResult<T>> {
  const prepared = await prepareJsonFileEditor(args);
  if (!prepared.success) return prepared;

  const serverJob = await prepared.editor.prepareServerJob();
  try {
    await prepared.editor.executeWithServerJob(serverJob, options);
  } catch {
    return { success: false, reason: 'sync_failed', jobSequenceId: serverJob.jobSequenceId };
  }

  return { success: true, newHash: prepared.newHash, jsonData: prepared.jsonData };
}

/**
 * Prepares `FileModifyEditor`s for every `infoAssessment.json` whose synced
 * access control references `labelName`. The caller supplies `transform` to
 * either rename the label (rewrite array entries) or delete it (filter it
 * out). Intended to be bundled with the `infoCourseInstance.json` edit in a
 * `MultiEditor` so the changes commit and sync atomically.
 *
 * Affected assessments are located by joining through the synced
 * `assessment_access_control_student_labels` table, matching the pattern
 * used by `AssessmentSetRenameEditor`.
 */
export async function prepareAccessControlLabelRewriteEditors({
  course,
  courseInstanceId,
  labelName,
  transform,
  locals,
}: {
  course: Course;
  courseInstanceId: string;
  labelName: string;
  transform: (labels: string[]) => string[];
  locals: { authz_data: AuthzData; course: Course; user: User };
}): Promise<FileModifyEditor[]> {
  const assessments = await sqldb.queryRows(
    sql.select_assessments_with_student_label,
    { course_instance_id: courseInstanceId, label_name: labelName },
    z.object({
      course_instance_directory: CourseInstanceSchema.shape.short_name,
      assessment_short_name: AssessmentSchema.shape.short_name,
    }),
  );

  const editors: FileModifyEditor[] = [];

  for (const assessment of assessments) {
    if (assessment.assessment_short_name == null) continue;

    const assessmentDir = path.join(
      course.path,
      'courseInstances',
      assessment.course_instance_directory,
      'assessments',
      assessment.assessment_short_name,
    );
    const infoPath = path.join(assessmentDir, 'infoAssessment.json');

    const prepared = await prepareJsonFileEditor<AssessmentJsonInput>({
      applyChanges: (contents) => {
        for (const rule of contents.accessControl ?? []) {
          if (rule.labels == null) continue;
          if (!rule.labels.includes(labelName)) continue;
          rule.labels = transform(rule.labels);
        }
        return contents;
      },
      jsonPath: infoPath,
      // No scoped hash: this edit is not driven by a user-held origHash.
      // FileModifyEditor's full-file hash still guards against TOCTOU at
      // write time, and shouldEdit() makes unchanged files a no-op.
      conflictCheck: { origHash: null, scope: (json) => json.accessControl ?? [] },
      locals,
      container: { rootPath: assessmentDir, invalidRootPaths: [] },
    });
    // `prepared` can only fail with reason 'conflict', which can't happen
    // when origHash is null.
    if (prepared.success) editors.push(prepared.editor);
  }

  return editors;
}
