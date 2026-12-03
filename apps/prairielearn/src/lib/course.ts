import { execa } from 'execa';
import fs from 'fs-extra';
import z from 'zod';

import { HttpStatusError } from '@prairielearn/error';
import * as namedLocks from '@prairielearn/named-locks';
import { contains } from '@prairielearn/path-utils';
import * as sqldb from '@prairielearn/postgres';
import { assertNever } from '@prairielearn/utils';
import { IdSchema } from '@prairielearn/zod';

import { syncAssessmentTitle } from '../models/assessment.js';
import {
  getCourseCommitHash,
  getLockNameForCoursePath,
  publishCourseSyncState,
  selectCourseById,
} from '../models/course.js';
import { softDeleteQuestions, syncQuestionQid, syncQuestionTitle } from '../models/question.js';
import { flushElementCache } from '../question-servers/freeform.js';
import { planAssessmentClientFilesSync } from '../sync/assessmentClientFiles.js';
import { type AssessmentEdit, planAssessmentEditSync } from '../sync/assessmentEdit.js';
import { type AssessmentLifecycle, planAssessmentLifecycle } from '../sync/assessmentLifecycle.js';
import {
  type AvailableQuestion,
  applyAssessmentRecovery,
  planAssessmentRecovery,
} from '../sync/assessmentRecovery.js';
import * as courseDB from '../sync/course-db.js';
import { syncAccessControl } from '../sync/fromDisk/accessControl.js';
import { syncAssessmentDefinitions, syncAssessmentEdit } from '../sync/fromDisk/assessments.js';
import * as infofile from '../sync/infofile.js';
import { planQuestionAssessmentSync } from '../sync/questionAssessmentSync.js';
import { type QuestionDeletion, planQuestionDeletion } from '../sync/questionDeleteSync.js';
import {
  getQuestionSyncPlan,
  syncNewQuestions,
  syncQuestionInfo,
  syncQuestionMetadata,
} from '../sync/questionSync.js';
import { changedSyncFingerprintKeys, getSyncFingerprint } from '../sync/syncFingerprint.js';
import { syncDiskToSqlWithLock } from '../sync/syncFromDisk.js';

import * as chunks from './chunks.js';
import { config } from './config.js';
import { type Course, type SyncFingerprint, type User, UserSchema } from './db-types.js';
import { features } from './features/index.js';
import { REPOSITORY_ROOT_PATH } from './paths.js';
import { type ServerJob, type ServerJobResult, createServerJob } from './server-jobs.js';

const sql = sqldb.loadSqlEquiv(import.meta.url);

/**
 * Check that an assessment_instance_id really belongs to the given course_instance_id
 *
 * @param assessment_instance_id - The assessment instance to check.
 * @param course_instance_id - The course instance it should belong to.
 */
export async function checkAssessmentInstanceBelongsToCourseInstance(
  assessment_instance_id: string,
  course_instance_id: string,
): Promise<void> {
  if (
    (await sqldb.queryOptionalScalar(
      sql.check_belongs,
      { assessment_instance_id, course_instance_id },
      IdSchema,
    )) == null
  ) {
    throw new HttpStatusError(403, 'Access denied');
  }
}

/**
 * Return the name and UID (email) for every owner of the specified course.
 *
 * @param course_id The ID of the course.
 */
export async function getCourseOwners(course_id: string): Promise<User[]> {
  return await sqldb.queryRows(sql.select_owners, { course_id }, UserSchema);
}

export interface PreparedCourseData {
  data: courseDB.CourseData;
  fingerprint: SyncFingerprint | null;
  revision: string;
}

/** Requires the course lock. Chunk uploads precede activation of their references. */
export async function syncCourseFromDisk({
  course,
  startGitHash,
  expectedRevision,
  job,
  preparedCourseData,
  editedPaths = [],
  questionDeletion,
  assessmentEdit,
  assessmentLifecycle,
  questionAssessmentEdit,
  forceFull = false,
  fromWorkingTree = false,
}: {
  course: Course;
  startGitHash: string | null;
  expectedRevision?: string;
  job: ServerJob;
  preparedCourseData?: PreparedCourseData;
  editedPaths?: string[];
  questionDeletion?: QuestionDeletion;
  assessmentEdit?: AssessmentEdit;
  assessmentLifecycle?: AssessmentLifecycle;
  questionAssessmentEdit?: string;
  forceFull?: boolean;
  fromWorkingTree?: boolean;
}): Promise<{ status: 'complete'; hadJsonErrors: boolean } | { status: 'sharing_error' }> {
  const fingerprint = await getSyncFingerprint(course);
  const withSyncFeatures = <T>(fn: () => T): T =>
    fingerprint ? features.runWithOverrides(fingerprint.features, fn) : fn();
  const endGitHash = await getCourseCommitHash(course.path);
  if (expectedRevision !== undefined && endGitHash !== expectedRevision) {
    throw new Error('The course checkout does not match the confirmed Git revision.');
  }
  if (startGitHash) {
    const revision = await execa('git', ['cat-file', '-e', `${startGitHash}^{commit}`], {
      cwd: course.path,
      reject: false,
    });
    if (revision.exitCode !== 0) startGitHash = null;
  }
  const previousState = (await selectCourseById(course.id)).sync_state;
  const changedKeys = fingerprint
    ? changedSyncFingerprintKeys(previousState?.fingerprint ?? null, fingerprint)
    : [];
  if (previousState?.incomplete) {
    job.info('Previous course sync did not finish; reprocessing all course metadata');
  }
  if (changedKeys.length > 0) {
    job.info(
      `Sync fingerprint changed (${changedKeys.join(', ')}); reprocessing all course metadata`,
    );
  }
  const partial = await withSyncFeatures(
    async (): Promise<{
      status: 'complete';
      hadJsonErrors: boolean;
    } | null> => {
      const canPlanPartialSync =
        !fromWorkingTree &&
        fingerprint &&
        !forceFull &&
        !!startGitHash &&
        !previousState?.incomplete &&
        changedKeys.length === 0;
      const assessmentClientFiles =
        canPlanPartialSync &&
        startGitHash &&
        expectedRevision &&
        !assessmentEdit &&
        !assessmentLifecycle
          ? await planAssessmentClientFilesSync({
              course,
              oldHash: startGitHash,
              newHash: endGitHash,
              editedPaths,
            })
          : null;
      if (assessmentClientFiles) {
        job.info(`Syncing assessment client files: ${assessmentClientFiles.assessmentName}`);
        const preparedChunks = config.chunksGenerator
          ? await chunks.prepareAssessmentClientFilesChunk({
              coursePath: course.path,
              courseId: course.id,
              commitHash: endGitHash,
              ...assessmentClientFiles,
            })
          : null;
        await sqldb.runInTransactionAsync(async () => {
          if (preparedChunks) await chunks.applyPreparedChunks(course.id, preparedChunks);
          await publishCourseSyncState(course.id, endGitHash, fingerprint);
        });
        if (preparedChunks) chunks.logChunkChangesToJob(preparedChunks.changes, job);
        return { status: 'complete', hadJsonErrors: false };
      }
      if (canPlanPartialSync && startGitHash && expectedRevision && assessmentEdit) {
        const change = await planAssessmentEditSync({
          course,
          oldHash: startGitHash,
          newHash: endGitHash,
          edit: assessmentEdit,
          editedPaths,
          sharingEnabled: fingerprint.features['question-sharing'],
        });
        if (change) {
          job.info(
            change.kind === 'title'
              ? 'Syncing assessment title'
              : 'Syncing assessment settings and structure',
          );
          await sqldb.runInTransactionAsync(async () => {
            if (change.kind === 'title') {
              await syncAssessmentTitle({
                course_id: course.id,
                assessment_id: change.assessmentId,
                title: change.title,
              });
            } else {
              await syncAssessmentEdit({ ...change, courseId: course.id });
            }
            await publishCourseSyncState(course.id, endGitHash, fingerprint);
          });
          if (change.kind === 'assessment') {
            for (const warning of change.assessment.warnings) job.warn(warning);
          }
          return { status: 'complete', hadJsonErrors: false };
        }
      }
      if (canPlanPartialSync && startGitHash && expectedRevision && assessmentLifecycle) {
        const change = await planAssessmentLifecycle({
          course,
          oldHash: startGitHash,
          newHash: endGitHash,
          edit: assessmentLifecycle,
          sharingEnabled: fingerprint.features['question-sharing'],
        });
        if (change) {
          job.info(`Syncing assessment ${assessmentLifecycle.tid}`);
          const preparedChunks =
            config.chunksGenerator && change.clientFiles
              ? await chunks.prepareAssessmentClientFilesChunk({
                  coursePath: course.path,
                  courseId: course.id,
                  commitHash: expectedRevision,
                  ...change.clientFiles,
                })
              : null;
          await sqldb.runInTransactionAsync(async () => {
            const { name_to_id_map } = await syncAssessmentDefinitions({
              assessments: change.assessments,
              courseId: course.id,
              courseInstanceId: change.instance.id,
              displayTimezone: change.instance.display_timezone,
              questionIds: change.questionIds,
              onlyPresent: true,
            });
            const assessmentId = name_to_id_map?.[assessmentLifecycle.tid];
            if (!assessmentId) throw new Error('Synced assessment ID is missing.');
            await syncAccessControl(change.instance.id, change.instance.display_timezone, [
              { assessmentId, rules: change.accessRules },
            ]);
            if (preparedChunks) await chunks.applyPreparedChunks(course.id, preparedChunks);
            await publishCourseSyncState(course.id, endGitHash, fingerprint);
          });
          if (preparedChunks) chunks.logChunkChangesToJob(preparedChunks.changes, job);
          for (const warning of change.warnings) job.warn(warning);
          return { status: 'complete', hadJsonErrors: false };
        }
      }
      if (canPlanPartialSync && startGitHash && expectedRevision && questionDeletion) {
        const deletion = await planQuestionDeletion({
          course,
          oldHash: startGitHash,
          newHash: endGitHash,
          deletion: questionDeletion,
          sharingEnabled: fingerprint.features['question-sharing'],
        });
        if (deletion) {
          job.info(`Syncing question deletions: ${deletion.qids.join(', ')}`);
          const prepared = config.chunksGenerator
            ? await chunks.prepareQuestionContentChunks({
                coursePath: course.path,
                courseId: course.id,
                qids: [],
                commitHash: endGitHash,
                deletedQids: deletion.qids,
              })
            : undefined;
          await sqldb.runInTransactionAsync(async () => {
            await softDeleteQuestions(course.id, deletion.questionIds);
            for (const assessment of deletion.assessments) {
              await syncAssessmentEdit({
                ...assessment,
                courseId: course.id,
                settingsChanged: false,
                syncStructure: true,
                syncTools: true,
                syncOrder: false,
                setId: null,
                moduleId: null,
              });
            }
            if (prepared) await chunks.applyPreparedChunks(course.id, prepared);
            await publishCourseSyncState(course.id, endGitHash, fingerprint);
          });
          for (const assessment of deletion.assessments) {
            for (const warning of assessment.assessment.warnings) job.warn(warning);
          }
          if (prepared) chunks.logChunkChangesToJob(prepared.changes, job);
          if (config.devMode) flushElementCache();
          return { status: 'complete', hadJsonErrors: false };
        }
      }
      const questionChanges =
        canPlanPartialSync && !questionDeletion
          ? await getQuestionSyncPlan({
              course,
              oldHash: startGitHash,
              newHash: endGitHash,
              editedPaths,
              questionAssessmentEdit,
              allowAssessmentRecovery: expectedRevision !== undefined,
            })
          : null;

      const dependentAssessments =
        questionChanges &&
        (await planQuestionAssessmentSync({
          course,
          changes: questionChanges.flatMap((change) =>
            change.kind === 'settings' && change.assessmentChange ? [change.assessmentChange] : [],
          ),
          sharingEnabled: fingerprint?.features['question-sharing'] ?? false,
        }));
      const recovery =
        questionChanges &&
        (await planAssessmentRecovery({
          course,
          available:
            expectedRevision !== undefined
              ? questionChanges.flatMap<AvailableQuestion>((change) => {
                  if (change.kind === 'create') {
                    return [{ qid: change.qid, preferences: change.question.preferences }];
                  }
                  if (change.kind === 'rename') {
                    return [
                      { qid: change.qid, oldQid: change.oldQid, preferences: change.preferences },
                    ];
                  }
                  return [];
                })
              : [],
          sharingEnabled: fingerprint?.features['question-sharing'] ?? false,
        }));
      const recoveryCanApply =
        recovery !== null &&
        (recovery.assessments.length === 0 ||
          !questionChanges?.some(
            (change) => change.kind === 'settings' || change.kind === 'recover',
          ));
      if (questionChanges !== null && dependentAssessments !== null && recoveryCanApply) {
        const qids = questionChanges.map((change) => change.qid);
        job.info(`Syncing question changes: ${qids.join(', ') || 'no changes'}`);
        const prepared =
          config.chunksGenerator && qids.length > 0
            ? await chunks.prepareQuestionContentChunks({
                coursePath: course.path,
                courseId: course.id,
                qids,
                commitHash: endGitHash,
                replacedQids: questionChanges.map((change) =>
                  change.kind === 'rename' ? change.oldQid : change.qid,
                ),
              })
            : undefined;
        await sqldb.runInTransactionAsync(async () => {
          await syncNewQuestions(
            course,
            questionChanges.filter((change) => change.kind === 'create'),
          );
          for (const change of questionChanges) {
            switch (change.kind) {
              case 'content':
              case 'create':
                break;
              case 'title':
                await syncQuestionTitle({
                  course_id: course.id,
                  qid: change.qid,
                  title: change.title,
                });
                break;
              case 'recover':
              case 'settings':
                job.info(`Reprocessing question metadata: ${change.qid}`);
                await syncQuestionInfo(course, change);
                for (const error of change.info.errors) job.error(error);
                for (const warning of change.info.warnings) job.warn(warning);
                break;
              case 'rename':
                await syncQuestionQid({
                  course_id: course.id,
                  old_qid: change.oldQid,
                  qid: change.qid,
                  title: change.title,
                });
                break;
              case 'metadata':
                await syncQuestionMetadata(course, change);
                break;
              default:
                assertNever(change);
            }
          }
          for (const assessment of dependentAssessments) {
            await syncAssessmentEdit({ ...assessment, courseId: course.id });
            for (const warning of assessment.assessment.warnings) job.warn(warning);
          }
          await applyAssessmentRecovery(course.id, recovery);
          if (prepared) await chunks.applyPreparedChunks(course.id, prepared);
          await publishCourseSyncState(course.id, endGitHash, fingerprint);
        });
        for (const assessment of recovery.assessments) {
          for (const warning of assessment.assessment.warnings) job.warn(warning);
        }
        if (prepared) chunks.logChunkChangesToJob(prepared.changes, job);
        if (config.devMode) flushElementCache();
        return {
          status: 'complete',
          hadJsonErrors: questionChanges.some(
            (change) =>
              (change.kind === 'recover' || change.kind === 'settings') &&
              infofile.hasErrors(change.info),
          ),
        };
      }
      return null;
    },
  );
  if (partial) return partial;

  job.info('Using full course sync');
  const data =
    preparedCourseData?.revision === endGitHash &&
    (fingerprint
      ? changedSyncFingerprintKeys(preparedCourseData.fingerprint, fingerprint).length === 0
      : preparedCourseData.fingerprint === null)
      ? preparedCourseData.data
      : await withSyncFeatures(() => courseDB.loadFullCourse(course.id, course.path));
  if (fingerprint?.devMode && data.course.data && !infofile.hasErrors(data.course)) {
    // Assessment imports are validated after the new course options have been applied.
    fingerprint.features['consume-public-questions'] = await features.enabled(
      'consume-public-questions',
      { course_id: course.id, institution_id: course.institution_id },
      data.course.data.options.devModeFeatures ?? {},
    );
  }
  // Full sync already publishes metadata in stages. Load the resulting entity IDs
  // before preparing chunks so there is no need to predict which IDs will change.
  const result = await withSyncFeatures(() => syncDiskToSqlWithLock(course, job, data));
  if (result.status !== 'complete') return { status: 'sharing_error' };

  const needsChunkRebuild =
    previousState?.chunksNeedRebuild || previousState?.fingerprint?.chunksGenerator === false;
  const prepared = config.chunksGenerator
    ? await chunks.prepareChunksForCourse({
        coursePath: course.path,
        courseId: course.id,
        courseData: data,
        oldHash: startGitHash,
        newHash: fromWorkingTree ? null : endGitHash,
        regenerateAll: fromWorkingTree || !startGitHash || needsChunkRebuild,
      })
    : undefined;
  await sqldb.runInTransactionAsync(async () => {
    if (prepared) await chunks.applyPreparedChunks(course.id, prepared);
    // A Git diff cannot describe working-tree chunks. When no fingerprint is recorded,
    // keep evidence of skipped generation until the chunks can be published from Git.
    await publishCourseSyncState(course.id, endGitHash, fingerprint, {
      chunksNeedRebuild:
        fromWorkingTree ||
        (!config.chunksGenerator &&
          !fingerprint &&
          (needsChunkRebuild || startGitHash !== endGitHash)),
    });
  });
  if (prepared) chunks.logChunkChangesToJob(prepared.changes, job);
  return { status: 'complete', hadJsonErrors: result.hadJsonErrors };
}

export async function pullAndUpdateCourse({
  course,
  userId,
  authnUserId,
}: {
  course: Course;
  userId: string | null;
  authnUserId: string | null;
}): Promise<{ jobSequenceId: string; jobPromise: Promise<ServerJobResult> }> {
  const serverJob = await createServerJob({
    type: 'sync',
    description: 'Pull from remote git repository',
    userId,
    authnUserId,
    courseId: course.id,
  });

  const gitEnv = process.env;
  if (config.gitSshCommand != null) {
    gitEnv.GIT_SSH_COMMAND = config.gitSshCommand;
  }

  const jobPromise = serverJob.execute(async (job) => {
    const { path, branch, repository } = course;

    if (!path) {
      job.fail('Path is not set for this course. Exiting...');
      return;
    }
    if (!branch || !repository) {
      job.fail('Git repository or branch are not set for this course. Exiting...');
      return;
    }

    // Safety check: refuse to perform git operations if the course is a
    // subdirectory of the PrairieLearn repository. Otherwise the `git clean`
    // and `git reset` commands could delete or modify files with pending changes.
    if (contains(REPOSITORY_ROOT_PATH, path)) {
      job.fail(
        'Cannot perform git operations on courses inside the PrairieLearn repository. Exiting...',
      );
      return;
    }

    const lockName = getLockNameForCoursePath(path);
    await namedLocks.doWithLock(
      lockName,
      {
        timeout: 5000,
        onNotAcquired: () => {
          job.fail('Another user is already syncing or modifying this course.');
        },
      },
      async () => {
        let startGitHash: string | null = null;

        // These should be set by the time we get here, but checking to allow typing to assume non-null.
        if (!path || !branch || !repository) {
          job.fail('Invalid state');
          return;
        }

        const gitOptions = { cwd: path, env: gitEnv };
        const coursePathExists = await fs.pathExists(path);
        if (!coursePathExists) {
          // path does not exist, start with 'git clone'
          job.info('Clone from remote git repository');
          await job.exec('git', ['clone', '-b', branch, repository, path], {
            // Executed in the root directory, but this shouldn't really matter.
            cwd: '/',
            env: gitEnv,
          });
        } else {
          // path exists, update remote origin address, then 'git fetch' and reset to latest with 'git reset'

          startGitHash = (await selectCourseById(course.id)).commit_hash;

          job.info('Updating to latest remote origin address');
          await job.exec('git', ['remote', 'set-url', 'origin', repository], gitOptions);

          job.info('Fetch from remote git repository');
          // `--prune` removes remote-tracking refs for branches that no longer
          // exist on the remote. Without it, a deleted branch would leave a stale
          // `origin/<branch>` ref behind, and we'd silently keep resetting to it.
          await job.exec('git', ['fetch', '--prune'], {
            ...gitOptions,
            // During GitHub incidents, fetches could take a long time. We use a
            // timeout to ensure that the sync won't hang indefinitely.
            //
            // Our editor code, which also interacts with GitHub, uses a shorter
            // timeout. This is important for editors, which typically complete
            // during the lifetime of a single request. We use a longer one here
            // to allow a full sync to be used as a backup method if a normal
            // fetch takes an inordinate amount of time. A full course sync occurs
            // in a server job in the background, so we don't have to worry about
            // serving 504 errors to clients from a long request.
            cancelSignal: AbortSignal.timeout(30_000),
          });

          job.info('Check that branch exists in remote git repository');
          try {
            await job.exec(
              'git',
              ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}`],
              gitOptions,
            );
          } catch {
            job.fail(`Branch "${branch}" does not exist in the remote git repository.`);
          }

          job.info('Restore staged and unstaged changes');
          await job.exec('git', ['restore', '--staged', '--worktree', '.'], gitOptions);

          job.info('Clean local files not in remote git repository');
          await job.exec('git', ['clean', '-fdx'], gitOptions);

          // `-B` creates or resets the local branch to match the remote. The
          // explicit start point also prevents git from treating the branch
          // name as a path when a file with the same name exists. `--force`
          // discards local changes like `reset --hard` would; some files (e.g.
          // ones affected by `.gitattributes` line-ending normalization) can
          // still appear modified after `git restore`.
          job.info('Check out branch and reset to remote git repository');
          await job.exec(
            'git',
            ['checkout', '--force', '-B', branch, '--track', `origin/${branch}`],
            gitOptions,
          );
        }

        job.info('Sync git repository to database');
        const syncResult = await syncCourseFromDisk({
          course,
          startGitHash,
          job,
          forceFull: true,
        });
        if (syncResult.status === 'sharing_error') {
          if (startGitHash) {
            await job.exec('git', ['reset', '--hard', startGitHash], gitOptions);
          }
          job.fail('Sync completely failed due to invalid question sharing edit.');
          return;
        }

        if (syncResult.hadJsonErrors) {
          job.fail('One or more JSON files contained errors and were unable to be synced.');
        }
      },
    );
  });

  return { jobSequenceId: serverJob.jobSequenceId, jobPromise };
}

/**
 * Extracts the "owner/repo.git" suffix from a Git repository URL,
 * handling both SSH (git@github.com:Org/repo.git) and HTTPS
 * (https://github.com/Org/repo.git) formats.
 */
function extractRepoSuffix(repository: string): string | null {
  // SSH format: git@host:owner/repo.git
  const sshMatch = repository.match(/:([^/]+\/[^/]+\.git)$/);
  if (sshMatch) return sshMatch[1];

  // HTTPS format: https://host/owner/repo.git
  const httpsMatch = repository.match(/\/([^/]+\/[^/]+\.git)$/);
  if (httpsMatch) return httpsMatch[1];

  return null;
}

export async function checkCourseRepositoryUrlExists(repository: string, excludeCourseId?: string) {
  const suffix = extractRepoSuffix(repository);
  if (suffix == null) {
    // Fall back to exact match if we can't parse the URL.
    return await sqldb.queryScalar(
      sql.exists_by_course_repository,
      { repository, exclude_course_id: excludeCourseId ?? null },
      z.boolean(),
    );
  }

  // Escape SQL LIKE wildcards so they are matched literally.
  const escapedSuffix = suffix.replaceAll('%', '\\%').replaceAll('_', '\\_');
  return await sqldb.queryScalar(
    sql.exists_by_course_repository_suffix,
    { suffix: escapedSuffix, exclude_course_id: excludeCourseId ?? null },
    z.boolean(),
  );
}

export async function checkCoursePathExists(path: string, excludeCourseId?: string) {
  const result = await sqldb.queryScalar(
    sql.exists_by_course_path,
    { path, exclude_course_id: excludeCourseId ?? null },
    z.boolean(),
  );
  return result;
}
