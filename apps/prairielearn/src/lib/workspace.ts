import { ok as assert } from 'node:assert';
import { promises as fsPromises } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import * as path from 'path';

import * as async from 'async';
import debugfn from 'debug';
import fs from 'fs-extra';
import klaw from 'klaw';
import type { Socket } from 'socket.io';
import * as tmp from 'tmp-promise';
import { z } from 'zod';

import { logger } from '@prairielearn/logger';
import { FileAccessError, contains, isContainedRelativePath } from '@prairielearn/path-utils';
import * as sqldb from '@prairielearn/postgres';
import * as Sentry from '@prairielearn/sentry';
import { checkSignedToken } from '@prairielearn/signed-token';
import * as workspaceUtils from '@prairielearn/workspace-utils';
import { DateFromISOString } from '@prairielearn/zod';

import * as chunks from './chunks.js';
import { config } from './config.js';
import {
  CourseCopyLimitError,
  copyContainedCoursePath,
  readCourseFile,
  resolveContainedPath,
  resolveCoursePath,
} from './course-files.js';
import {
  CourseSchema,
  QuestionSchema,
  VariantSchema,
  type Workspace,
  WorkspaceHostSchema,
  WorkspaceSchema,
} from './db-types.js';
import * as issues from './issues.js';
import { renderMustache } from './mustache.js';
import * as socketServer from './socket-server.js';
import * as workspaceHostUtils from './workspaceHost.js';

const debug = debugfn('prairielearn:workspace');
const sql = sqldb.loadSqlEquiv(import.meta.url);

const WorkspaceDataSchema = z.object({
  workspace: WorkspaceSchema,
  variant: VariantSchema,
  question: QuestionSchema,
  course: CourseSchema,
});

const WorkspaceVersionAndGradedFilesSchema = z.object({
  workspace_version: WorkspaceSchema.shape.version,
  workspace_graded_files: QuestionSchema.shape.workspace_graded_files,
});

interface DiskWorkspaceFile {
  name: string;
  localPath: string;
}

interface BufferWorkspaceFile {
  name: string;
  buffer: Buffer | string;
  mode?: number;
}

type WorkspaceFile = DiskWorkspaceFile | BufferWorkspaceFile;

interface DynamicWorkspaceFile {
  name?: string;
  contents?: string;
  encoding?: BufferEncoding;
  questionFile?: string;
  serverFilesCourseFile?: string;
  mode?: number;
}

interface InitializeResult {
  sourcePath: string;
  destinationPath: string;
  version: number;
  copyLimitExceeded: boolean;
}

interface FileGenerationError {
  file: string;
  msg: string;
  err?: any;
  data?: Record<string, any>;
}

/**
 * Internal error type for tracking submission with format issues.
 */
export class SubmissionFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SubmissionFormatError';
  }
}

const pendingStartups = new Set<Promise<void>>();

export async function stop() {
  await Promise.allSettled(pendingStartups);
}

export function init(): void {
  assert(socketServer.io);
  workspaceUtils.init(socketServer.io);
  socketServer.io
    .of(workspaceUtils.WORKSPACE_SOCKET_NAMESPACE)
    .use((socket, next) => {
      if (!socket.handshake.auth.workspace_id) {
        next(new Error('No workspace_id provided'));
        return;
      }

      if (
        !socket.handshake.auth.token ||
        !checkSignedToken(
          socket.handshake.auth.token,
          { workspace_id: socket.handshake.auth.workspace_id },
          config.secretKey,
        )
      ) {
        next(new Error('Invalid token'));
        return;
      }

      next();
    })
    .on('connection', connection);
}

/**
 * Called when a client connects to the workspace namespace.
 */
function connection(socket: Socket) {
  // The middleware will have already ensured that this property exists and
  // that the client possesses a token that is valid for this workspace ID.
  const workspace_id = socket.handshake.auth.workspace_id;

  socket.on('joinWorkspace', (callback: (result: any) => void) => {
    void socket.join(`workspace-${workspace_id}`);

    sqldb.queryRow(sql.select_workspace, { workspace_id }, WorkspaceSchema).then(
      (workspace) => callback({ workspace_id, state: workspace.state, version: workspace.version }),
      (err) => {
        callback({ errorMessage: err.message });
        Sentry.captureException(err);
      },
    );
  });

  socket.on('startWorkspace', () => {
    const promise = startup(workspace_id)
      .catch(async (err) => {
        logger.error(`Error starting workspace ${workspace_id}`, err);
        await workspaceUtils.updateWorkspaceState(
          workspace_id,
          'stopped',
          `Error! Click "Reboot" to try again. Detail: ${err}`,
        );
      })
      .finally(() => pendingStartups.delete(promise));
    pendingStartups.add(promise);
  });

  socket.on('heartbeat', (callback?: (result: any) => void) => {
    // TODO: remove the callback parameter in the future once all clients have been updated.
    sqldb
      .queryScalar(sql.update_workspace_heartbeat_at_now, { workspace_id }, DateFromISOString)
      .then(
        (heartbeat_at) => callback?.({ workspace_id, heartbeat_at }),
        (err) => {
          callback?.({ errorMessage: err.message });
          Sentry.captureException(err);
        },
      );
  });
}

async function controlContainer(workspace_id: string, action: 'getGradedFiles'): Promise<string>;
async function controlContainer(
  workspace_id: string,
  action: 'init',
  options: { useInitialZip: boolean; launch_uuid: string },
): Promise<void>;

async function controlContainer(
  workspace_id: string,
  action: 'init' | 'getGradedFiles',
  options = {},
): Promise<any> {
  const workspace_host = await sqldb.queryOptionalRow(
    sql.select_workspace_host,
    { workspace_id },
    WorkspaceHostSchema,
  );
  if (workspace_host == null) {
    throw new Error(`No host for workspace_id=${workspace_id}`);
  }
  if (!config.workspaceEnable) return;

  const postJson = { workspace_id, action, options };
  const res = await fetch(`http://${workspace_host.hostname}/`, {
    method: 'post',
    body: JSON.stringify(postJson),
    headers: { 'Content-Type': 'application/json' },
  });

  if (action === 'getGradedFiles') {
    if (!res.ok) {
      throw new SubmissionFormatError((await res.json()).message);
    }

    const body = res.body;
    if (!body) {
      throw new SubmissionFormatError('No response body');
    }

    const contentDisposition = res.headers.get('content-disposition');
    if (contentDisposition == null) throw new Error('Content-Disposition is null');
    const match = contentDisposition.match(/^attachment; filename="(.*)"$/);
    if (!match) throw new Error(`Content-Disposition format error: ${contentDisposition}`);
    const zipPath = await tmp.tmpName({ postfix: '.zip' });

    debug(`controlContainer: saving ${zipPath}`);

    try {
      await fsPromises.writeFile(zipPath, body);
      return zipPath;
    } catch (error) {
      await fs.remove(zipPath);
      throw error;
    }
  }

  if (res.ok) return;

  // if there was an error, we should have an error message from the host
  const json = await res.json();
  throw new Error(`Error from workspace host: ${json.message}`);
}

type StartupAction = 'bail' | 'initialize-then-launch' | 'launch-only' | 'noop';

/**
 * Resolves what `startup()` should do once it has locked the workspace row.
 * The state and version may have changed since the initial unlocked read —
 * most notably, a concurrent reset can increment the version while
 * `initialize()` is running, in which case we must not place the now-stale
 * files we generated.
 */
export function decideStartupAction({
  initialState,
  lockedState,
  initializeVersion,
  lockedVersion,
}: {
  initialState: 'uninitialized' | 'stopped';
  lockedState: Workspace['state'];
  initializeVersion: number | null;
  lockedVersion: number;
}): StartupAction {
  if (initialState === 'uninitialized' && lockedState === 'uninitialized') {
    return initializeVersion === lockedVersion ? 'initialize-then-launch' : 'bail';
  }
  if (lockedState === 'stopped') return 'launch-only';
  return 'noop';
}

async function startup(workspace_id: string): Promise<void> {
  const result = await sqldb.queryRow(sql.select_workspace, { workspace_id }, WorkspaceSchema);
  const state = result.state;

  if (state !== 'uninitialized' && state !== 'stopped') return;

  const useInitialZip = state === 'uninitialized';

  let initializeResult: InitializeResult | null = null;
  if (state === 'uninitialized') {
    initializeResult = await initialize(workspace_id);
  }

  // We don't lock the above call to `initialize()` because it contains
  // a fair amount of I/O and we don't want to hold a lock during a
  // potentially long operation. However, we will lock here to ensure
  // that we don't run into problems if `startup()` was called concurrently
  // somewhere else:
  //
  // - We don't want an interleaving of state transitions like this:
  //   stopped -> launching -> stopped -> launching
  // - We don't want multiple hosts trying to assign a host for the same
  //   workspace at the same time.
  let launch_uuid = null as string | null;
  let movedInitializeFiles = false as boolean;
  try {
    await sqldb.runInTransactionAsync(async () => {
      // First, lock the workspace row.
      const workspace = await sqldb.queryRow(
        sql.select_and_lock_workspace,
        { workspace_id },
        WorkspaceSchema,
      );

      const action = decideStartupAction({
        initialState: state,
        lockedState: workspace.state,
        initializeVersion: initializeResult?.version ?? null,
        lockedVersion: workspace.version,
      });

      if (action === 'bail' || action === 'noop') return;

      if (action === 'initialize-then-launch') {
        assert(initializeResult);
        // Leave the workspace uninitialized so a retry rebuilds all starter files.
        if (initializeResult.copyLimitExceeded) {
          await workspaceUtils.updateWorkspaceMessage(
            workspace_id,
            'Workspace starter files exceed the copy limit. Please contact your instructor.',
          );
          return;
        }
        // First, move any existing directory out of the way to get a clean start. This
        // should never happen in production environments, but when running
        // workspaces locally in development, we may end up trying to reuse the
        // same workspace ID and thus directory, for instance if the database
        // is reset in the middle of testing. In that case, we want to ensure
        // that we don't try to write on top of an existing directory, as this
        // could lead to unexpected behavior.
        try {
          const timestampSuffix = new Date().toISOString().replaceAll(/[^a-zA-Z0-9]/g, '-');
          await fs.move(
            initializeResult.destinationPath,
            `${initializeResult.destinationPath}-bak-${timestampSuffix}`,
            { overwrite: true },
          );
        } catch (err: any) {
          // If the directory couldn't be moved because it didn't exist, ignore the error.
          // But otherwise, rethrow it.
          if (err.code !== 'ENOENT') {
            throw err;
          }
        }

        // Next, move the newly created directory into place. This will be
        // done with a lock held, so we shouldn't worry about other processes
        // trying to work with these directories at the same time.
        await fs.move(initializeResult.sourcePath, initializeResult.destinationPath, {
          overwrite: true,
        });
        movedInitializeFiles = true;

        await workspaceUtils.updateWorkspaceState(
          workspace_id,
          'stopped',
          'Initialization complete',
        );
      }

      launch_uuid = await workspaceUtils.startWorkspaceLaunch(
        workspace_id,
        'Assigning workspace host',
      );
    });
  } finally {
    // If initialize() created a temp directory but we didn't move it into
    // place (version changed, another call won the race, or a reboot happened
    // during initialization), clean it up to avoid stranded directories.
    if (initializeResult !== null && !movedInitializeFiles) {
      await fs.remove(initializeResult.sourcePath).catch((err) => {
        logger.error(
          `Failed to remove workspace temp directory: ${initializeResult.sourcePath}`,
          err,
        );
      });
    }
  }

  // Bail out if needed; this should only ever occur if another host is
  // already trying to assign this host to a workspace.
  if (launch_uuid === null) return;

  const launch = { id: workspace_id, launch_uuid };
  try {
    await launchOnHost(launch, useInitialZip);
  } catch (err: any) {
    logger.error(`Error launching workspace ${workspace_id}`, err);
    // The student may have rebooted or reset the workspace while we were
    // waiting for a host. This failure must not stop the launch that replaced
    // this one. A failure here must not reach the caller, which stops the
    // workspace without checking which launch is current.
    await workspaceUtils
      .updateWorkspaceLaunchState(launch, {
        state: 'stopped',
        message: `Error! Click "Reboot" to try again. Detail: ${err}`,
      })
      .catch((stopErr) => {
        logger.error(`Error stopping failed launch of workspace ${workspace_id}`, stopErr);
        Sentry.captureException(stopErr);
      });
  }
}

/**
 * Assigns a host to a launch and tells that host to start the container.
 * Returns without doing anything further once the launch has been superseded.
 */
async function launchOnHost(
  launch: { id: string; launch_uuid: string },
  useInitialZip: boolean,
): Promise<void> {
  const workspace_id = launch.id;

  let attempt = 0;
  while (true) {
    if (attempt > config.workspaceLaunchingRetryAttempts) {
      throw new Error('Time exceeded to deploy more computational resources');
    }

    const { workspace_host_id, launch_current } = await assignHost(launch);
    if (!launch_current) return;
    if (workspace_host_id) {
      // Success, we got a host.
      break;
    }

    if (!config.workspaceAutoscalingEnabled) {
      // If no autoscaler is running, there won't be any new hosts after retrying.
      throw new Error(
        'No workspace host is available. Ensure the workspace-host process is running ',
      );
    }

    const t = attempt * config.workspaceLaunchingRetryIntervalSec;
    const current = await workspaceUtils.updateWorkspaceLaunchMessage(
      launch,
      `Deploying more computational resources (${t} seconds elapsed)`,
    );
    if (!current) return;
    await sleep(config.workspaceLaunchingRetryIntervalSec * 1000);
    attempt++;
  }

  if (
    !(await workspaceUtils.updateWorkspaceLaunchMessage(launch, 'Sending launch command to host'))
  ) {
    return;
  }
  await controlContainer(workspace_id, 'init', {
    useInitialZip,
    launch_uuid: launch.launch_uuid,
  });
}

/**
 * This function constructs the initial state of a workspace.
 *
 * We'll construct the initial directory on disk in a temporary location and
 * then return the path to that directory, as well as the path that the
 * directory should be moved to. The caller is responsible for obtaining a
 * lock for this workspace and moving the directory into its final location.
 * Locking ensures that multiple hosts can't clobber writes to the same
 * workspace. This is mostly important on NFS volumes, where renames (moves)
 * are not atomic.
 */
async function initialize(workspace_id: string): Promise<InitializeResult> {
  const { workspace, variant, question, course } = await sqldb.queryRow(
    sql.select_workspace_data,
    { workspace_id },
    WorkspaceDataSchema,
  );

  assert(question.qid, `Workspace ${workspace_id} is part of a question that has no directory`);

  const course_path = chunks.getRuntimeDirectoryForCourse({ id: course.id, path: course.path });
  await chunks.ensureChunksForCourseAsync(course.id, {
    type: 'question',
    questionId: question.id,
  });

  // local workspace files
  const questionBasePath = path.join(course_path, 'questions', question.qid);
  const serverFilesCoursePath = path.join(course_path, 'serverFilesCourse');

  // base workspace directory wherever we are uploading to
  const remoteDirName = `workspace-${workspace_id}-${workspace.version}`;
  const remotePath = path.join(remoteDirName, 'current');

  const root = config.workspaceHomeDirRoot;
  const destinationPath = path.join(root, remotePath);
  const sourcePath = `${destinationPath}-${crypto.randomUUID()}`;

  const { fileGenerationErrors } = await generateWorkspaceFiles({
    serverFilesCoursePath,
    questionBasePath,
    params: variant.params,
    correctAnswers: variant.true_answer,
    targetPath: sourcePath,
  });
  const copyLimitExceeded = fileGenerationErrors.some(
    ({ err }) => err instanceof CourseCopyLimitError,
  );

  // Update permissions so that the directory and all contents are owned by the
  // workspace user. Only root can change ownership; when running natively as a
  // regular user, the container starts as root and the image's entrypoint
  // handles ownership instead.
  if (!copyLimitExceeded && process.getuid?.() === 0) {
    for await (const file of klaw(sourcePath, { preserveSymlinks: true })) {
      await fsPromises.lchown(
        file.path,
        config.workspaceJobsDirectoryOwnerUid,
        config.workspaceJobsDirectoryOwnerGid,
      );
    }
  }

  if (fileGenerationErrors.length > 0) {
    const output = fileGenerationErrors.map((error) => `${error.file}: ${error.msg}`).join('\n');
    await issues.insertIssue({
      variantId: variant.id,
      studentMessage: 'Error initializing workspace files',
      instructorMessage: 'Error initializing workspace files',
      manuallyReported: false,
      courseCaused: true,
      courseData: { workspace, variant, question, course },
      systemData: {
        courseErrData: {
          // This is shown in the console log of the issue
          outputBoth: output,
          // This data is only shown if user is admin (e.g., in dev mode).
          errors: fileGenerationErrors.map((error) => ({
            ...error,
            // Since error is typically not serializable, a custom object is created.
            err: serializeError(error.err),
          })),
        },
      },
      userId: null,
      authnUserId: null,
    });
  }

  return { sourcePath, destinationPath, version: workspace.version, copyLimitExceeded };
}

export async function generateWorkspaceFiles({
  serverFilesCoursePath,
  questionBasePath,
  params,
  correctAnswers,
  targetPath,
}: {
  serverFilesCoursePath: string;
  questionBasePath: string;
  params: Record<string, any> | null;
  correctAnswers: Record<string, any> | null;
  targetPath: string;
}): Promise<{ fileGenerationErrors: FileGenerationError[] }> {
  const coursePath = path.dirname(serverFilesCoursePath);
  const localPath = path.join(questionBasePath, 'workspace');
  const templatePath = path.join(questionBasePath, 'workspaceTemplates');

  const fileGenerationErrors: FileGenerationError[] = [];

  async function resolveWorkspaceSourceDir(dirPath: string, label: string) {
    try {
      return await resolveCoursePath(coursePath, dirPath);
    } catch (err) {
      if (err instanceof FileAccessError) {
        fileGenerationErrors.push({
          file: label,
          err,
          msg: `Workspace directory "${label}" points outside the course directory.`,
        });
      }
      return null;
    }
  }

  const resolvedLocalPath = await resolveWorkspaceSourceDir(localPath, 'workspace');

  // Keep preserveSymlinks so klaw never traverses a symlink out of the course.
  // Emit symlink entries as static files so copyContainedCoursePath can validate
  // and dereference legitimate in-course file and directory links below.
  const staticFiles: WorkspaceFile[] = resolvedLocalPath
    ? (
        await async
          .mapSeries(
            klaw(resolvedLocalPath, { preserveSymlinks: true }),
            async (file: klaw.Item): Promise<WorkspaceFile | null> => {
              return file.stats.isFile() || file.stats.isSymbolicLink()
                ? { name: path.relative(resolvedLocalPath, file.path), localPath: file.path }
                : null;
            },
          )
          .catch(() => {
            // Path does not exist or is not accessible, do nothing
            return [] as (WorkspaceFile | null)[];
          })
      ).filter((file): file is WorkspaceFile => !!file)
    : [];

  const mustacheParams = { params, correct_answers: correctAnswers };

  const resolvedTemplatePath = await resolveWorkspaceSourceDir(templatePath, 'workspaceTemplates');

  // Walk templates manually instead of using klaw so symlink targets are
  // validated before descending into linked directories. Track active ancestors
  // to break symlink cycles without skipping duplicate links to the same dir.
  const templateFiles: WorkspaceFile[] = [];
  if (resolvedTemplatePath) {
    const ancestorDirs = new Set<string>();
    const walkTemplates = async (currentDir: string, relativeBase: string) => {
      let entries: string[];
      try {
        entries = await fsPromises.readdir(currentDir);
      } catch {
        return;
      }
      const realCurrentDir = await fsPromises.realpath(currentDir);
      ancestorDirs.add(realCurrentDir);
      try {
        for (const name of entries) {
          if (name.toLowerCase() === '.git') continue;
          const entryPath = path.join(currentDir, name);
          const relPath = relativeBase ? path.join(relativeBase, name) : name;
          const generatedFileName = relPath.replace(/\.mustache$/i, '');
          try {
            const stat = await fsPromises.lstat(entryPath);
            let effectivePath = entryPath;
            let effectiveStat = stat;
            if (stat.isSymbolicLink()) {
              effectivePath = await resolveCoursePath(coursePath, entryPath);
              effectiveStat = await fsPromises.stat(effectivePath);
            }
            if (effectiveStat.isDirectory()) {
              const realDir = await fsPromises.realpath(effectivePath);
              if (![...ancestorDirs].some((ancestor) => contains(realDir, ancestor))) {
                await walkTemplates(effectivePath, relPath);
              }
            } else if (effectiveStat.isFile()) {
              templateFiles.push({
                name: generatedFileName,
                buffer: renderMustache(
                  await readCourseFile(coursePath, effectivePath),
                  mustacheParams,
                ),
                mode: effectiveStat.mode,
              });
            }
          } catch (err: any) {
            fileGenerationErrors.push({
              file: generatedFileName,
              err,
              msg: `Error rendering workspace template file: ${err.message}`,
            });
            if (!(err instanceof FileAccessError)) {
              // File cannot be rendered, treat file as static file
              templateFiles.push({ name: generatedFileName, localPath: entryPath });
            }
          }
        }
      } finally {
        ancestorDirs.delete(realCurrentDir);
      }
    };
    await walkTemplates(resolvedTemplatePath, '');
  }

  const dynamicFiles: WorkspaceFile[] =
    (params?._workspace_files as DynamicWorkspaceFile[] | null)
      ?.map((file: DynamicWorkspaceFile, i: number): WorkspaceFile | null => {
        // Ignore files without a name
        if (!file.name) {
          fileGenerationErrors.push({
            file: `Dynamic file ${i}`,
            msg: 'Dynamic workspace file does not include a name. File ignored.',
            data: file,
          });
          return null;
        }
        try {
          // Discard names with directory traversal outside the home directory
          if (!isContainedRelativePath(file.name, false)) {
            fileGenerationErrors.push({
              file: file.name,
              msg: 'Dynamic workspace file has an absolute path or includes a name that traverses outside the home directory. File ignored.',
              data: file,
            });
            return null;
          }
          const normalizedFilename = path.normalize(file.name);

          if (file.questionFile || file.serverFilesCourseFile) {
            const basePath = file.questionFile ? questionBasePath : serverFilesCoursePath;
            const localPath = path.join(
              basePath,
              file.questionFile ?? file.serverFilesCourseFile ?? '',
            );
            // Discard paths with directory traversal outside the question
            if (!contains(basePath, localPath, false)) {
              fileGenerationErrors.push({
                file: file.name,
                msg: `Dynamic workspace file points to a local file outside the ${file.questionFile ? 'question' : 'serverFilesCourse'} directory. File ignored.`,
                data: file,
              });
              return null;
            }
            // To avoid race conditions, no check if file exists here, rather an exception is
            // captured when attempting to copy.
            return {
              name: normalizedFilename,
              localPath,
            };
          }

          // Discard encodings outside of explicit list of allowed encodings
          if (file.encoding && !['utf-8', 'base64', 'hex'].includes(file.encoding)) {
            fileGenerationErrors.push({
              file: file.name,
              msg: `Dynamic workspace file has unsupported file encoding (${file.encoding}). File ignored.`,
              data: file,
            });
            return null;
          }

          // Validate mode if provided. We're open to supporting other modes in the future,
          // but for now we're keeping things simple and consistent with the file permissions
          // that we'd get from reading Git-tracked files off disk, as Git doesn't track
          // permission bits other than the executable bit.
          if (file.mode !== undefined && file.mode !== 0o644 && file.mode !== 0o755) {
            fileGenerationErrors.push({
              file: file.name,
              msg: `Dynamic workspace file has unsupported mode (${file.mode.toString(8)}). Only 0o644 and 0o755 are supported. File ignored.`,
              data: file,
            });
            return null;
          }

          if (!('contents' in file)) {
            fileGenerationErrors.push({
              file: file.name,
              msg: 'Dynamic workspace file has neither "contents" nor "questionFile" nor "serverFilesCourseFile". Blank file created.',
              data: file,
            });
          }

          return {
            name: normalizedFilename,
            buffer: Buffer.from(file.contents ?? '', file.encoding || 'utf-8'),
            mode: file.mode,
          };
        } catch (err: any) {
          // Error retrieving contents of dynamic file. Ignoring file.
          fileGenerationErrors.push({
            file: file.name,
            msg: `Error decoding dynamic workspace file: ${err.message}`,
            err,
            data: file,
          });
          return null;
        }
      })
      .filter((file): file is WorkspaceFile => !!file) ?? [];

  const allWorkspaceFiles = staticFiles.concat(templateFiles).concat(dynamicFiles);

  await fs.ensureDir(targetPath);

  if (allWorkspaceFiles.length > 0) {
    for (const workspaceFile of allWorkspaceFiles) {
      try {
        // Resolve destinations within targetPath (allowing .git in student workspaces)
        // and dereference copied links so relative course links work in the isolated
        // workspace and cannot be chained by a later write to escape targetPath.
        const targetFile = await resolveContainedPath(targetPath, workspaceFile.name);
        await fs.ensureDir(path.dirname(targetFile));
        if ('localPath' in workspaceFile) {
          await copyContainedCoursePath(coursePath, workspaceFile.localPath, targetFile, {
            dereference: true,
          });
        } else {
          // Preserve executable bits if they were captured by setting mode during writeFile
          if (workspaceFile.mode !== undefined) {
            // Only preserve executable bits, use 644 or 755 based on whether source was executable.
            // We do this for consistent behavior in local development. Git doesn't track r/w bits,
            // so we don't want instructors to have something that works locally but not in production.
            const isExecutable = (workspaceFile.mode & 0o111) !== 0;
            await fs.writeFile(targetFile, workspaceFile.buffer, {
              mode: isExecutable ? 0o755 : 0o644,
            });
          } else {
            await fs.writeFile(targetFile, workspaceFile.buffer);
          }
        }
      } catch (err: any) {
        fileGenerationErrors.push({
          file: workspaceFile.name,
          msg: `Workspace file could not be written to workspace: ${err.message}`,
          err,
          data: { workspaceFile },
        });
        debug(`File ${workspaceFile.name} could not be written`, err);
        if (err instanceof CourseCopyLimitError) break;
      }
    }
  }

  return { fileGenerationErrors };
}

async function assignHost(launch: {
  id: string;
  launch_uuid: string;
}): Promise<workspaceHostUtils.WorkspaceHostAssignment> {
  if (!config.workspaceEnable) return { workspace_host_id: null, launch_current: true };

  const assignment = await workspaceHostUtils.assignWorkspaceToHost(
    launch,
    config.workspaceLoadHostCapacity,
  );
  debug(
    `assignHost(): workspace_id=${launch.id}, workspace_host_id=${assignment.workspace_host_id}`,
  );
  return assignment;
}

export async function getGradedFiles(workspace_id: string): Promise<string | null> {
  let zipPath: string | null = null;
  const workspace = await sqldb.queryRow(sql.select_workspace, { workspace_id }, WorkspaceSchema);

  if (workspace.state === 'uninitialized') {
    // there are no files yet
    return null;
  }

  if (workspace.state === 'launching') {
    // Startup scripts may replace graded files while the container is launching.
    throw new SubmissionFormatError(
      'The workspace is still launching. Please try saving again once it is running.',
    );
  }

  if (workspace.state === 'running') {
    // Attempt to get the files directly from the host.
    try {
      zipPath = await controlContainer(workspace_id, 'getGradedFiles');
    } catch (err: any) {
      logger.error('Error getting graded files from container', err);
      if (err instanceof SubmissionFormatError) throw err;
    }
  }

  // If this is null, something went wrong, so fall back to fetching from the filesystem.
  if (zipPath == null) {
    zipPath = await getGradedFilesFromFileSystem(workspace_id);
  }

  return zipPath;
}

async function getGradedFilesFromFileSystem(workspace_id: string): Promise<string | null> {
  const { workspace_version, workspace_graded_files } = await sqldb.queryRow(
    sql.select_workspace_version_and_graded_files,
    { workspace_id },
    WorkspaceVersionAndGradedFilesSchema,
  );
  const zipPath = await tmp.tmpName({ postfix: '.zip' });

  const remoteName = `workspace-${workspace_id}-${workspace_version}`;
  const remoteDir = path.join(config.workspaceHomeDirRoot, remoteName, 'current');

  await using gradedFiles = await workspaceUtils
    .openWorkspaceGradedFiles(remoteDir, workspace_graded_files ?? [], {
      maxFiles: config.workspaceMaxGradedFilesCount,
      maxSize: config.workspaceMaxGradedFilesSize,
    })
    .catch((err: Error) => {
      // Turn any error into a `SubmissionFormatError` so that it is handled correctly.
      throw new SubmissionFormatError(err.message);
    });

  try {
    await workspaceUtils.writeWorkspaceGradedFilesArchive(
      gradedFiles,
      fs.createWriteStream(zipPath),
    );
  } catch (error) {
    await fs.remove(zipPath);
    throw error;
  }
  debug(`Zipped graded files as ${zipPath}`);
  return zipPath;
}

function serializeError(
  err: (Error & { data?: any; cause?: Error }) | null,
): (Error & { data?: any; cause?: Error }) | null {
  if (err == null) return err;
  return {
    ...err,
    stack: err.stack,
    data: err.data,
    message: err.message,
    cause: err.cause,
  };
}
