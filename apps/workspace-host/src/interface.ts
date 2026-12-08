#!/usr/bin/env node

import * as fs from 'node:fs/promises';
import * as http from 'node:http';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';

import { ECRClient } from '@aws-sdk/client-ecr';
import { S3 } from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import * as async from 'async';
import { Mutex } from 'async-mutex';
import bodyParser from 'body-parser';
import debugfn from 'debug';
import Docker from 'dockerode';
import express, { type Response } from 'express';
import asyncHandler from 'express-async-handler';
import minimist from 'minimist';
import * as shlex from 'shlex';
import { z } from 'zod';

import { cache } from '@prairielearn/cache';
import { DockerName, setupDockerAuth } from '@prairielearn/docker-utils';
import { assertSupportedImageRegistry } from '@prairielearn/docker-utils/registry';
import { logger } from '@prairielearn/logger';
import * as sqldb from '@prairielearn/postgres';
import { run } from '@prairielearn/run';
import * as Sentry from '@prairielearn/sentry';
import * as workspaceUtils from '@prairielearn/workspace-utils';

import { makeAwsClientConfig, makeS3ClientConfig } from './lib/aws.js';
import { config, loadConfig } from './lib/config.js';
import { parseDockerLogs } from './lib/docker.js';
import {
  resumeWorkspaceAfterHostRestart,
  startExamGraceSnapshotScheduler,
} from './lib/exam-grace-snapshots.js';
import { APP_ROOT_PATH, REPOSITORY_ROOT_PATH } from './lib/paths.js';
import * as socketServer from './lib/socket-server.js';

interface WorkspaceServerSettings {
  instance_id?: string;
  hostname?: string;
  server_to_container_hostname?: string;
  port?: number;
}

/**
 * These schemas are somewhat duplicated from db-types.ts in apps/prairielearn.
 * TODO: break out types into a shared package.
 */
const WorkspaceRowSchema = z.object({
  id: z.coerce.string(),
  state: z.enum(['uninitialized', 'stopped', 'launching', 'running']),
  launch_uuid: z.string().nullable(),
  launch_port: z.coerce.number().nullable(), // BIGINT, but always fits a number
  version: z.coerce.number(), // BIGINT, but always fits a number
});

const SelectWorkspaceSchema = z.object({
  version: z.coerce.number(), // BIGINT, but always fits a number
  course_id: z.coerce.string(),
  institution_id: z.coerce.string(),
});

const PortOccupiedSchema = z.boolean();

const WorkspaceSettingsRowSchema = z.object({
  workspace_image: z.string(),
  workspace_port: z.number().nullable(),
  workspace_home: z.string().nullable(),
  workspace_graded_files: z.array(z.string()),
  workspace_args: z.string().nullable(),
  workspace_enable_networking: z.boolean().nullable(),
  workspace_environment: z.record(z.string(), z.any()).nullable(),
  workspace_url_rewrite: z.boolean().nullable(),
});

// _getWorkspaceSettings transforms WorkspaceSettingsRowSchema into this shape.
type WorkspaceSettings = z.infer<typeof WorkspaceSettingsRowSchema> & {
  workspace_args: string;
  workspace_enable_networking: boolean;
  workspace_environment: string[];
};

interface Workspace {
  id: string | number;
  version: number;
  launch_uuid: string;
  launch_port: number;
  local_name: string;
  remote_name: string;
  course_id: string;
  institution_id: string;
  settings: WorkspaceSettings;
}

class SafeForStudentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SafeForStudentError';
  }
}

let server: http.Server | undefined;
const workspace_server_settings: WorkspaceServerSettings = {};

const sql = sqldb.loadSqlEquiv(import.meta.url);
const debug = debugfn('prairielearn:interface');
const docker = new Docker();

async function updateLoadCount() {
  const params = { instance_id: workspace_server_settings.instance_id };

  await sqldb.runInTransactionAsync(async () => {
    // Lock in a separate statement so the recount gets a fresh snapshot after
    // any concurrent workspace assignment finishes.
    await sqldb.execute(sql.lock_workspace_host_for_load_count_update, params);
    await sqldb.execute(sql.update_load_count, params);
  });
}

const app = express();
app.use(Sentry.requestHandler());
app.use(bodyParser.urlencoded({ extended: false }));
app.use(bodyParser.json());

app.get(
  '/status',
  asyncHandler(async (req, res) => {
    const containers = await docker.listContainers({ all: true }).catch(() => null);

    let db_status: string | null | undefined;
    try {
      await updateLoadCount();
      db_status = 'ok';
    } catch {
      db_status = null;
    }

    if (!containers || !db_status) {
      // We must have both Docker and database access in order to consider
      // ourselves healthy.
      res.status(500);
    } else {
      res.status(200);
    }
    res.json({
      docker: containers,
      postgres: db_status,
    });
  }),
);

// TODO: refactor into RESTful endpoints (https://github.com/PrairieLearn/PrairieLearn/pull/2841#discussion_r467245108)
app.post(
  '/',
  asyncHandler(async (req, res) => {
    const workspace_id = req.body.workspace_id;
    const action = req.body.action;
    if (workspace_id == null) {
      res.status(500).send('Missing workspace_id');
    } else if (action == null) {
      res.status(500).send('Missing action');
    } else if (action === 'init') {
      const useInitialZip: boolean = req.body.options?.useInitialZip ?? false;
      await initSequence(workspace_id, useInitialZip, res);
    } else if (action === 'getGradedFiles') {
      await sendGradedFilesArchive(workspace_id, res);
    } else if (action === 'stop') {
      await cleanupInactiveWorkspace(String(workspace_id));
      res.sendStatus(200);
    } else if (action === 'getLogs') {
      await sendLogs(workspace_id, res);
    } else {
      res.status(500).send(`Action '${action}' undefined`);
    }
  }),
);

app.use(Sentry.expressErrorHandler());

function getPostgresConfig() {
  return {
    user: config.postgresqlUser,
    database: config.postgresqlDatabase,
    host: config.postgresqlHost,
    password: config.postgresqlPassword ?? undefined,
    max: config.postgresqlPoolSize,
    idleTimeoutMillis: config.postgresqlIdleTimeoutMillis,
    ssl: config.postgresqlSsl,
  };
}

async
  .series([
    async () => {
      let configPaths = [
        // To support Git worktrees (useful for agentic development), we'll look
        // for config files in `~/.config/prairielearn/config.json`. We check here
        // first so the following repo/app configs can still take precedence.
        path.join(os.homedir(), '.config', 'prairielearn', 'config.json'),
        // For backwards compatibility, we'll check the repository root before loading
        // app-specific config.
        path.join(REPOSITORY_ROOT_PATH, 'config.json'),
        // The app config file is checked last so that it will always take precedence.
        path.join(APP_ROOT_PATH, 'config.json'),
      ];

      // If a config file was specified on the command line, we'll use that
      // instead of the default locations.

      const argv = minimist(process.argv.slice(2));
      if ('config' in argv) {
        configPaths = [argv['config']];
      }

      await loadConfig(configPaths);
      if (config.runningInEc2) {
        // copy discovered variables into workspace_server_settings
        workspace_server_settings.instance_id = config.instanceId;
        workspace_server_settings.hostname = config.hostname;
        workspace_server_settings.server_to_container_hostname = config.hostname;
      } else {
        // Otherwise, use the defaults in the config file
        config.instanceId = config.workspaceDevHostInstanceId;
        workspace_server_settings.instance_id = config.workspaceDevHostInstanceId;
        workspace_server_settings.hostname = config.workspaceDevHostHostname;
        workspace_server_settings.server_to_container_hostname =
          config.workspaceDevContainerHostname;
      }
    },
    async () => {
      if (config.sentryDsn) {
        await Sentry.init({
          dsn: config.sentryDsn,
          environment: config.sentryEnvironment,
        });
      }
    },
    async () => {
      // Always grab the port from the config
      workspace_server_settings.port = config.workspaceHostPort;
    },
    async () => {
      const pgConfig = getPostgresConfig();
      logger.verbose(
        `Connecting to database ${pgConfig.user}@${pgConfig.host}:${pgConfig.database}`,
      );
      const idleErrorHandler = function (err: Error) {
        logger.error('idle client error', err);
        // https://github.com/PrairieLearn/PrairieLearn/issues/2396
        process.exit(1);
      };
      await sqldb.initAsync(pgConfig, idleErrorHandler);
      logger.verbose('Successfully connected to database');
    },
    async () => {
      server = http.createServer(app);
      server.listen(workspace_server_settings.port);
      logger.info(`Workspace server listening on port ${workspace_server_settings.port}`);
    },
    async () => socketServer.init(),
    async () => workspaceUtils.init(socketServer.io),
    async () => {
      /**
       * Set up a periodic pruning of containers that shouldn't exist.
       *
       *  Note that this updates the load count. The cron job that kills workspace
       *  hosts will only kill hosts that have a load count of 0. This should ensure
       *  that we never kill a host before its had a chance to spin down all its
       * containers (and flush their logs and record their disk usage).
       */
      async function pruneContainersTimeout() {
        try {
          await pruneStoppedContainers();
          await pruneRunawayContainers();
          await updateLoadCount();
          // Development may share Docker with unrelated workloads.
          if (config.runningInEc2) {
            await docker.pruneVolumes();
          }
        } catch (err) {
          logger.error('Error pruning containers and volumes', err);
          Sentry.captureException(err);
        }

        setTimeout(pruneContainersTimeout, config.workspaceHostPruneContainersSec * 1000);
      }
      setTimeout(pruneContainersTimeout, config.workspaceHostPruneContainersSec * 1000);
    },
    async () => {
      // Add ourselves to the workspace hosts directory. After we
      // do this we will start receiving requests so everything else
      // must be initialized before this.
      await sqldb.execute(sql.insert_workspace_hosts, {
        hostname: workspace_server_settings.hostname + ':' + workspace_server_settings.port,
        instance_id: workspace_server_settings.instance_id,
      });
    },
    async () => {
      // If we have any running workspaces, we're probably recovering from a
      // crash and we should sync files to S3
      const workspaces = await sqldb.queryRows(
        sql.recover_crash_workspaces,
        { instance_id: workspace_server_settings.instance_id },
        WorkspaceRowSchema,
      );
      await async.eachSeries(workspaces, async (ws) => {
        if (ws.state === 'launching') {
          // We don't know what state the container is in, kill it and let the
          // user retry initializing it.
          await workspaceUtils.updateWorkspaceState(ws.id, 'stopped', 'Status unknown');
          await cleanupInactiveWorkspace(ws.id);
        }
      });

      // Especially in dev mode, there may be containers that are running but
      // don't correspond to any known workspace. Clean them up.
      const allContainers = await docker.listContainers({
        all: true,
        filters: JSON.stringify({ label: ['prairielearn.workspace-id'] }),
      });
      for (const container of allContainers) {
        const containerWorkspaceId = container.Labels['prairielearn.workspace-id'];
        const workspace = workspaces.find((ws) => ws.id === containerWorkspaceId);
        if (workspace) {
          // A process crash during a snapshot can leave Docker paused. Recover
          // before starting the scheduler so this cannot interrupt a new capture.
          if (
            workspace.state === 'running' &&
            container.Names.includes(`/workspace-${workspace.launch_uuid}`) &&
            container.State === 'paused'
          ) {
            await resumeWorkspaceAfterHostRestart(
              docker.getContainer(container.Id),
              workspace,
              workspace_server_settings.instance_id!,
            );
          }
          continue;
        }

        logger.info(
          `Killing dangling container ${container.Id} for workspace ${containerWorkspaceId}`,
        );
        await killAndRemoveWorkspace(containerWorkspaceId, docker.getContainer(container.Id));
      }
    },
    async () => {
      await cache.init({
        type: config.cacheType,
        keyPrefix: config.cacheKeyPrefix,
        redisUrl: config.redisUrl,
      });
    },
    async () => {
      await startExamGraceSnapshotScheduler({
        postgresConfig: getPostgresConfig(),
        instanceId: workspace_server_settings.instance_id!,
        docker,
      });
    },
  ])
  .then(() => {
    logger.info('Workspace host ready');
  })
  .catch(async function (err) {
    Sentry.captureException(err);
    logger.error('Error initializing workspace host:', err);
    await markSelfUnhealthy(err);
  });

/**
 * Remove any recently stopped containers. These are identified by having a
 * non-null launch_uuid and launch_port, but are marked as stopped by the main
 * PrairieLearn instance.
 */
async function pruneStoppedContainers() {
  const instance_id = workspace_server_settings.instance_id;
  const recently_stopped = await sqldb.queryRows(
    sql.get_stopped_workspaces,
    { instance_id },
    WorkspaceRowSchema,
  );
  await async.each(recently_stopped, async (ws) => cleanupInactiveWorkspace(ws.id));
}

async function cleanupInactiveWorkspace(workspaceId: string) {
  await sqldb.runInTransactionAsync(async () => {
    const workspace = await sqldb.queryOptionalRow(
      sql.select_and_lock_inactive_workspace,
      { workspace_id: workspaceId, instance_id: workspace_server_settings.instance_id },
      WorkspaceRowSchema,
    );
    if (!workspace) return;

    // Unassigned workspace snapshots rely on the absence of container writers.
    // Keep the assignment until every local container has actually stopped.
    const containers = await docker.listContainers({
      all: true,
      filters: JSON.stringify({ label: [`prairielearn.workspace-id=${workspace.id}`] }),
    });
    for (const info of containers) {
      if (!(await killAndRemoveWorkspace(workspace.id, docker.getContainer(info.Id)))) return;
    }
    await sqldb.execute(sql.clear_workspace_on_shutdown, {
      workspace_id: workspace.id,
      instance_id: workspace_server_settings.instance_id,
    });
  });
}

/**
 * Remove any containers that are running but do not have a corresponding launch_uuid in the database.
 */
async function pruneRunawayContainers() {
  const instance_id = workspace_server_settings.instance_id;
  const db_workspaces = await sqldb.queryRows(
    sql.get_running_workspaces,
    { instance_id },
    WorkspaceRowSchema,
  );

  const db_workspaces_uuid_set = new Set(db_workspaces.map((ws) => `workspace-${ws.launch_uuid}`));
  let running_workspaces: Docker.ContainerInfo[] | undefined;
  try {
    running_workspaces = await docker.listContainers({ all: true });
  } catch {
    // Nothing to do
    return;
  }

  await async.each(running_workspaces, async (container_info) => {
    if (container_info.Names.length !== 1) return;
    // Remove the preceding forward slash
    const name = container_info.Names[0].slice(1);
    if (!name.startsWith('workspace-') || db_workspaces_uuid_set.has(name)) return;
    const container = docker.getContainer(container_info.Id);
    const containerWorkspaceId = container_info.Labels['prairielearn.workspace-id'];

    await killAndRemoveWorkspace(containerWorkspaceId, container);
  });
}

/**
 * Looks up a docker container by the UUID used to launch it.
 * Throws an exception if the container was not found or if there
 * are multiple containers with the same UUID (this shouldn't happen?)
 * @param launch_uuid UUID to search by
 */
async function _getDockerContainerByLaunchUuid(launch_uuid: string): Promise<Docker.Container> {
  try {
    const containers = await docker.listContainers({
      filters: JSON.stringify({ name: [`workspace-${launch_uuid}`] }),
    });
    return docker.getContainer(containers[0].Id);
  } catch (err) {
    logger.error(`Error looking up container for launch_uuid ${launch_uuid}`, err);
    throw err;
  }
}

/**
 * Attempts to kill and remove a container. Will fail silently if the container
 * is already stopped or does not exist.
 *
 * After the container is removed, the workspace's disk usage will be updated.
 * Returns whether Docker confirms that the container is no longer running.
 */
async function killAndRemoveWorkspace(workspace_id: string | number, container: Docker.Container) {
  try {
    await container.inspect();

    try {
      await container.kill();
    } catch (err) {
      logger.error('Error killing container', err);
    }

    // Flush all logs from this container to S3. We must do this before the
    // container is removed, otherwise any remaining logs will be lost.
    try {
      await flushLogsToS3(container);
    } catch (err) {
      Sentry.captureException(err);
      logger.error('Error flushing container logs to S3', err);
    }

    try {
      await container.remove({ v: true });
    } catch (err) {
      Sentry.captureException(err);
      logger.error('Error removing stopped container', err);
    }
  } catch (err) {
    // This container doesn't exist on this machine.
    logger.error('Could not inspect container', err);
    Sentry.captureException(err);
  }

  try {
    await workspaceUtils.updateWorkspaceDiskUsage(
      workspace_id.toString(),
      config.workspaceHostHomeDirRoot,
    );
  } catch (err) {
    logger.error('Error updating workspace disk usage', err);
    Sentry.captureException(err);
  }

  return await container.inspect().then(
    (info) => !info.State.Running,
    (error) => {
      if (error.statusCode === 404) return true;
      throw error;
    },
  );
}

/**
 * Marks the host as "unhealthy", we typically want to do this when we hit some unrecoverable error.
 * This will also set the "unhealthy__at" field if applicable.
 *
 * @param reason The reason that this host is unhealthy
 */
async function markSelfUnhealthy(reason: Error | string) {
  try {
    Sentry.captureException(reason);
    const params = {
      instance_id: workspace_server_settings.instance_id,
      unhealthy_reason: reason,
    };
    await sqldb.execute(sql.mark_host_unhealthy, params);
    logger.warn('Marked self as unhealthy', reason);
  } catch (err) {
    // This could error if we don't even have a DB connection. In that case, we
    // should let the main server mark us as unhealthy.
    logger.error('Could not mark self as unhealthy', err);
  }
}

async function checkDiskSpace() {
  // Docker Desktop's data directory may not be accessible from this process.
  if (!config.runningInEc2) return;

  try {
    const { DockerRootDir } = await docker.info();
    const { bavail, bsize } = await fs.statfs(DockerRootDir);
    const availableBytes = bavail * bsize;
    if (availableBytes < config.workspaceHostMinAvailableDiskMB * 1_000_000) {
      await markSelfUnhealthy(`Low Docker disk space: ${availableBytes} bytes available`);
    }
  } catch (err) {
    logger.error('Error checking Docker disk space', err);
    Sentry.captureException(err);
  }
}

/**
 * Looks up a workspace object by the workspace id.
 * This object contains all columns in the 'workspaces' table as well as:
 * - local_name (container name)
 * - remote_name (subdirectory name on disk)
 *
 * Throws an error if the workspace has no launch_uuid.
 *
 * @param workspace_id Workspace ID to search by.
 * @returns Workspace object, as described above.
 */
async function _getWorkspace(workspace_id: string | number) {
  if (workspace_server_settings.instance_id === undefined) {
    throw new Error('Workspace server settings are not initialized');
  }

  const row = await sqldb.queryRow(
    sql.get_workspace,
    { workspace_id, instance_id: workspace_server_settings.instance_id },
    // Safety check. In production, this should never happen
    // (the query above hasn't returned a null launch_uuid since 2022).
    // https://github.com/PrairieLearn/PrairieLearn/pull/14232#discussion_r2873015226
    WorkspaceRowSchema.extend({ launch_uuid: z.string() }),
  );

  return {
    ...row,
    local_name: `workspace-${row.launch_uuid}`,
    remote_name: `workspace-${row.id}-${row.version}`,
  };
}

const _allocateContainerPortMutex = new Mutex();

/**
 * Allocates and returns an unused port for a workspace.  This will insert the new port into the workspace table.
 * @returns Port that was allocated to the workspace.
 */
async function _allocateContainerPort(workspace_id: string | number): Promise<number> {
  /** Check if a port is considered free in the database */
  async function check_port_db(port: number) {
    const params = {
      instance_id: workspace_server_settings.instance_id,
      port,
    };
    const port_used = await sqldb.queryScalar(sql.get_is_port_occupied, params, PortOccupiedSchema);
    return !port_used;
  }

  /** Spin up a server to check if a port is free */
  async function check_port_server(port: number) {
    return new Promise((res) => {
      const server = net.createServer();
      server.listen(port, function () {
        server.once('close', function () {
          res(true);
        });
        server.close();
      });
      server.on('error', function (_) {
        res(false);
      });
    });
  }

  return _allocateContainerPortMutex.runExclusive(async () => {
    let port: number | undefined;
    let done = false;
    // Max attempts <= 0 means unlimited attempts, > 0 mean a finite number of attempts.
    const max_attempts =
      config.workspaceHostMaxPortAllocationAttempts > 0
        ? config.workspaceHostMaxPortAllocationAttempts
        : Infinity;
    for (let i = 0; !done && i < max_attempts; i++) {
      // Generate a random port from the ranges specified in config.
      port =
        config.workspaceHostMinPortRange +
        Math.floor(
          Math.random() * (config.workspaceHostMaxPortRange - config.workspaceHostMinPortRange),
        );
      if (!(await check_port_db(port))) continue;
      if (!(await check_port_server(port))) continue;
      done = true;
    }
    if (!done || !port) {
      throw new Error(`Failed to allocate port after ${max_attempts} attempts!`);
    }
    await sqldb.execute(sql.set_workspace_launch_port, {
      workspace_id,
      launch_port: port,
      instance_id: workspace_server_settings.instance_id,
    });
    return port;
  });
}

function _checkServer(workspace: Workspace): Promise<void> {
  const startTimeout = config.workspaceStartTimeoutSec * 1000;
  const healthCheckInterval = config.workspaceHealthCheckIntervalSec * 1000;
  const healthCheckTimeout = config.workspaceHealthCheckTimeoutSec * 1000;

  const startTime = performance.now();
  return new Promise<void>((resolve, reject) => {
    function checkWorkspace() {
      const hostname = workspace_server_settings.server_to_container_hostname;
      const port = workspace.launch_port;
      fetch(`http://${hostname}:${port}/`, {
        signal: AbortSignal.timeout(healthCheckTimeout),
      })
        .then(() => {
          // We might get all sorts of strange status codes from the server.
          // This is okay since it still means the server is running and we're
          // getting responses. So we don't need to check the response status.
          resolve();
        })
        .catch(() => {
          // This includes cases where we couldn't connect to the docker container.

          // Do nothing, because errors are expected while the container is launching.
          const endTime = performance.now();
          if (endTime - startTime > startTimeout) {
            const { id, version, launch_uuid } = workspace;
            reject(
              new Error(
                `Max startup time exceeded for workspace ${id} (version ${version}, launch uuid ${launch_uuid})`,
              ),
            );
          } else {
            setTimeout(checkWorkspace, healthCheckInterval);
          }
        });
    }
    checkWorkspace();
  });
}

/**
 * Looks up all the question-specific workspace launch settings associated with a workspace id.
 * @param workspace_id Workspace ID to search by.
 * @returns Workspace launch settings.
 */
async function _getWorkspaceSettings(workspace_id: string | number): Promise<WorkspaceSettings> {
  const row = await sqldb.queryRow(
    sql.select_workspace_settings,
    { workspace_id },
    WorkspaceSettingsRowSchema,
  );
  const workspace_environment = row.workspace_environment || {};

  // Set base URL needed by certain workspaces (e.g., jupyterlab, rstudio)
  workspace_environment['WORKSPACE_BASE_URL'] = `/pl/workspace/${workspace_id}/container/`;
  // Set networking disabled status for workspaces that have actions that depend on it (e.g., vscode)
  if (!row.workspace_enable_networking) {
    workspace_environment['WORKSPACE_NETWORKING_DISABLED'] = '1';
  }

  const settings = {
    ...row,
    workspace_args: row.workspace_args || '',
    workspace_enable_networking: !!row.workspace_enable_networking,
    // Convert {key: 'value'} to ['key=value'] and {key: null} to ['key'] for Docker API
    workspace_environment: Object.entries(workspace_environment).map(([k, v]) =>
      v === null ? k : `${k}=${v}`,
    ),
  } satisfies WorkspaceSettings;

  if (config.cacheImageRegistry) {
    const repository = new DockerName(settings.workspace_image);
    repository.setCacheRegistry(config.cacheImageRegistry);
    const newImage = repository.getCombined();
    logger.info(`Using ${newImage} for ${settings.workspace_image}`);
    settings.workspace_image = newImage;
  }

  return settings;
}

const ProgressDetailsSchema = z.record(
  z.string(),
  z.object({
    current: z.number(),
    total: z.number(),
  }),
);
type ProgressDetails = z.infer<typeof ProgressDetailsSchema>;

async function _getCachedProgressDetails(workspace_image: string): Promise<ProgressDetails> {
  const rawProgressDetails = await cache.get(`workspaceProgressInit:${workspace_image}`);

  // Use Zod to validate the data. If it is invalid, we will set it to the empty object.
  const validatedProgressDetails = ProgressDetailsSchema.safeParse(rawProgressDetails);
  return validatedProgressDetails.success ? validatedProgressDetails.data : {};
}

async function _pullImage(workspace: Workspace) {
  if (!config.workspacePullImagesFromDockerHub) {
    logger.info('Not pulling docker image');
    return;
  }

  await workspaceUtils.updateWorkspaceMessage(workspace.id, 'Checking image');
  const workspace_image = workspace.settings.workspace_image;
  logger.info(`Pulling docker image: ${workspace_image}`);

  // We only auth if a specific ECR registry is configured. Otherwise, we'll
  // assume we're pulling from a public registry.
  const ecr = new ECRClient(makeAwsClientConfig());
  const auth = config.cacheImageRegistry ? await setupDockerAuth(ecr) : null;

  if (!config.cacheImageRegistry) {
    assertSupportedImageRegistry(workspace_image);
  }

  let percentDisplayed = false;
  let stream: NodeJS.ReadableStream | undefined;
  try {
    stream = await docker.pull(workspace_image, { authconfig: auth });
  } catch (err) {
    logger.error(
      `Error pulling "${workspace_image}" image; attempting to fall back to cached version.`,
      err,
    );
    return;
  }

  // We monitor the pull progress to calculate the
  // percentage complete. This is roughly "current / total",
  // but as docker pulls new layers the "total" can
  // increase, which would cause the percentage to
  // decrease. To avoid this, we track a "base" value for
  // both "current" and "total" and compute the percentage
  // as an increment above these values. This ensures that
  // our percentage starts at 0, ends at 100, and never
  // decreases. It has the disadvantage that the percentage
  // will tend to go faster at the start (when we only know
  // about a few layers) and slow down at the end (when we
  // know about all layers). To allow for more accurate
  // progress reporting, we cache the layer details after
  // the first successful pull. This allows us to reference
  // the previously pulled layers and provide a more accurate
  // percentage calculation on any subsequent pulls.

  const progressDetails = await _getCachedProgressDetails(workspace_image);

  const progressDetailsInit: ProgressDetails = {};
  let current = 0;
  let total = 0;
  let fraction = 0;
  let currentBase: number;
  let fractionBase: number;
  let outputCount = 0;
  let percentCache = -1;
  let dateCache = Date.now() - 1e6;

  await new Promise((resolve, reject) => {
    docker.modem.followProgress(
      stream,
      (err) => {
        if (err) {
          reject(err);
          return;
        }

        if (!percentDisplayed) {
          resolve(null);
          return;
        }

        const toDatabase = false;
        cache.set(
          `workspaceProgressInit:${workspace_image}`,
          progressDetailsInit,
          1000 * 60 * 60 * 24 * 30, // 30 days
        );
        void workspaceUtils
          .updateWorkspaceMessage(workspace.id, 'Pulling image (100%)', toDatabase)
          .catch((err) => {
            logger.error('Error updating workspace message', err);
            Sentry.captureException(err);
          })
          .then(resolve);
      },
      (output) => {
        debug('Docker pull output: ', output);
        if ('progressDetail' in output && output.progressDetail.total) {
          // track different states (Download/Extract)
          // separately by making them separate keys
          const key = `${output.id}/${output.status}`;
          progressDetails[key] = output.progressDetail;
          progressDetailsInit[key] = { ...output.progressDetail, current: 0 };
        }
        current = Object.values(progressDetails).reduce(
          (current, detail) => detail.current + current,
          0,
        );
        const newTotal = Object.values(progressDetails).reduce(
          (total, detail) => detail.total + total,
          0,
        );
        if (outputCount <= 200) {
          // limit progress initially to wait for most layers to be seen
          current = Math.min(current, (outputCount / 200) * newTotal);
        }
        if (newTotal > total) {
          total = newTotal;
          currentBase = current;
          fractionBase = fraction;
        }
        if (total > 0) {
          outputCount++;
          const fractionIncrement =
            total > currentBase ? (current - currentBase) / (total - currentBase) : 0;
          fraction = fractionBase + (1 - fractionBase) * fractionIncrement;
          const percent = Math.floor(fraction * 100);
          const date = Date.now();
          const percentDelta = percent - percentCache;
          const dateDeltaSec = (date - dateCache) / 1000;
          if (percentDelta > 0 && dateDeltaSec >= config.workspacePercentMessageRateLimitSec) {
            percentCache = percent;
            dateCache = date;
            percentDisplayed = true;
            const toDatabase = false;
            workspaceUtils
              .updateWorkspaceMessage(workspace.id, `Pulling image (${percent}%)`, toDatabase)
              .catch((err) => {
                logger.error('Error updating workspace message', err);
                Sentry.captureException(err);
              });
          }
        }
      },
    );
  });
}

async function _createContainer(workspace: Workspace): Promise<Docker.Container> {
  const { local_name, remote_name, launch_port, settings } = workspace;

  const jobDirectory = config.workspaceHostHomeDirRoot;
  const workspaceDir = process.env.HOST_JOBS_DIR
    ? path.join(process.env.HOST_JOBS_DIR, 'workspaces')
    : jobDirectory;

  // Where docker will see the jobs (host path outside docker container).
  const workspacePath = path.join(workspaceDir, remote_name, 'current');
  // Where we are putting the job files relative to the server (`/jobs` inside Docker container).
  const workspaceJobPath = path.join(jobDirectory, remote_name, 'current');

  const [containerPath, workspacePort] = await run(async () => {
    // If all three of these are known, inspect is not necessary.
    if (
      settings.workspace_home != null &&
      settings.workspace_port != null &&
      settings.workspace_url_rewrite != null
    ) {
      return [settings.workspace_home, settings.workspace_port];
    }

    const inspectResults = await docker.getImage(settings.workspace_image).inspect();
    const labels = inspectResults.Config.Labels;
    const home = settings.workspace_home ?? labels?.['com.prairielearn.workspace.home'];
    const portStr = settings.workspace_port ?? labels?.['com.prairielearn.workspace.port'];
    if (home == null) {
      throw new SafeForStudentError(
        'Workspace home directory not specified in question settings or image labels',
      );
    }
    if (portStr == null) {
      throw new SafeForStudentError(
        'Workspace port not specified in question settings or image labels',
      );
    }
    const port = Number(portStr);
    if (Number.isNaN(port) || port <= 0 || port > 65535) {
      throw new SafeForStudentError('Workspace port is not a valid port number');
    }

    if (settings.workspace_url_rewrite == null) {
      // If the url_rewrite setting was not previously set, we'll use the label
      // value and default to true if not specified. This value is not used
      // here, but in the proxy middleware logic, so we save it to the database
      // for later reference.
      const urlRewrite =
        labels?.['com.prairielearn.workspace.rewrite-url']?.toLowerCase() ?? 'true';

      if (!['true', 'false'].includes(urlRewrite)) {
        throw new SafeForStudentError('Workspace URL rewrite setting is not a valid boolean value');
      }
      await sqldb.execute(sql.update_workspace_url_rewrite, {
        workspace_id: workspace.id,
        url_rewrite: urlRewrite === 'true',
      });
    }

    return [home, port];
  });
  const args = settings.workspace_args.trim();

  let networkMode = 'bridge';
  if (!settings.workspace_enable_networking) {
    if (config.workspaceSupportNoInternet) {
      networkMode = 'no-internet';
    } else {
      logger.verbose('Workspace requested unsupported feature enableNetworking:false');
    }
  }

  debug(`Creating docker container for image=${settings.workspace_image}`);
  debug(`Exposed port: ${workspacePort}`);
  debug(`Networking enabled: ${settings.workspace_enable_networking}`);
  debug(`Network mode: ${networkMode}`);
  debug(`Env vars: ${settings.workspace_environment}`);
  debug(
    `User binding: ${config.workspaceJobsDirectoryOwnerUid}:${config.workspaceJobsDirectoryOwnerGid}`,
  );
  debug(`Port binding: ${workspacePort}:${launch_port}`);
  debug(`Volume mount: ${workspacePath}:${containerPath}`);
  debug(`Container name: ${local_name}`);

  try {
    await fs.access(workspaceJobPath);
  } catch (err) {
    throw new Error('Could not access workspace files.', { cause: err });
  }

  // Only root can change ownership. See the corresponding comment in
  // `initialize()` in `apps/prairielearn/src/lib/workspace.ts`.
  if (process.getuid?.() === 0) {
    await fs.chown(
      workspaceJobPath,
      config.workspaceJobsDirectoryOwnerUid,
      config.workspaceJobsDirectoryOwnerGid,
    );
  }

  const container = await docker.createContainer({
    Image: settings.workspace_image,
    ExposedPorts: {
      [`${workspacePort}/tcp`]: {},
    },
    Env: settings.workspace_environment,
    User: `${config.workspaceJobsDirectoryOwnerUid}:${config.workspaceJobsDirectoryOwnerGid}`,
    HostConfig: {
      PortBindings: {
        [`${workspacePort}/tcp`]: [{ HostPort: `${launch_port}` }],
      },
      Binds: [`${workspacePath}:${containerPath}`],
      Memory: config.workspaceDockerMemory,
      MemorySwap: config.workspaceDockerMemorySwap,
      KernelMemory: config.workspaceDockerKernelMemory,
      DiskQuota: config.workspaceDockerDiskQuota,
      CpuPeriod: config.workspaceDockerCpuPeriod,
      CpuQuota: config.workspaceDockerCpuQuota,
      PidsLimit: config.workspaceDockerPidsLimit,
      IpcMode: 'private',
      NetworkMode: networkMode,
      Ulimits: [
        {
          // Disable core dumps, which can get very large and bloat our storage.
          Name: 'core',
          Soft: 0,
          Hard: 0,
        },
      ],
    },
    Labels: {
      'prairielearn.workspace-id': String(workspace.id),
      'prairielearn.workspace-version': String(workspace.version),
      'prairielearn.course-id': String(workspace.course_id),
      'prairielearn.institution-id': String(workspace.institution_id),
    },
    Cmd: args?.length ? shlex.split(args) : undefined,
    name: local_name,
    Volumes: {
      [containerPath]: {},
    },
  });

  await updateLoadCount();

  return container;
}

async function _startContainer(workspace: Workspace, container: Docker.Container) {
  return await sqldb.runInTransactionAsync(async () => {
    const current = await sqldb.queryRow(
      sql.select_and_lock_workspace,
      { workspace_id: workspace.id },
      WorkspaceRowSchema,
    );
    if (
      current.state !== 'launching' ||
      current.launch_uuid !== workspace.launch_uuid ||
      current.version !== workspace.version
    ) {
      return false;
    }
    await workspaceUtils.updateWorkspaceMessage(workspace.id, 'Starting container');
    await container.start();
    return true;
  });
}

/**
 * Wrapper around `updateWorkspaceState()` that will ensure any errors don't
 * propagate to the caller. Useful during the initialization sequence when we
 * would mark the host as unhealthy if an error occurred while updating the state.
 */
function safeUpdateWorkspaceState(
  workspaceId: string | number,
  state: 'stopped',
  message?: string,
) {
  workspaceUtils.updateWorkspaceState(workspaceId, state, message).catch((err) => {
    logger.error('Error updating workspace state', err);
    Sentry.captureException(err);
  });
}

/** Called by the main server the first time a workspace is used by a user */
async function initSequence(workspace_id: string | number, useInitialZip: boolean, res: Response) {
  // send 200 immediately to prevent socket hang up from _pullImage()
  res.status(200).send(`Preparing container for workspace ${workspace_id}`);

  // Check before pulling or creating a container so failed launches also trigger a check.
  await checkDiskSpace();

  const uuid = crypto.randomUUID();
  const params = {
    workspace_id,
    launch_uuid: uuid,
    instance_id: workspace_server_settings.instance_id,
  };
  await sqldb.execute(sql.set_workspace_launch_uuid, params);

  const { version, course_id, institution_id } = await sqldb.queryRow(
    sql.select_workspace,
    { workspace_id },
    SelectWorkspaceSchema,
  );

  logger.info(`Launching workspace-${workspace_id}-${version} (useInitialZip=${useInitialZip})`);
  try {
    // Only errors at this level will set host to unhealthy.

    const workspace = await run(async () => {
      try {
        debug('init: configuring workspace');
        return {
          id: workspace_id,
          course_id,
          institution_id,
          version,
          launch_uuid: uuid,
          local_name: `workspace-${uuid}`,
          remote_name: `workspace-${workspace_id}-${version}`,
          launch_port: await _allocateContainerPort(workspace_id),
          settings: await _getWorkspaceSettings(workspace_id),
        } satisfies Workspace;
      } catch (err) {
        logger.error(`Error configuring workspace ${workspace_id}`, err);
        safeUpdateWorkspaceState(
          workspace_id,
          'stopped',
          'Error configuring workspace. Click "Reboot" to try again.',
        );
      }
    });

    if (!workspace) return; // don't set host to unhealthy

    try {
      await _pullImage(workspace);
    } catch (err) {
      const image = workspace.settings.workspace_image;
      logger.error(`Error pulling image ${image} for workspace ${workspace.id}`, err);
      safeUpdateWorkspaceState(
        workspace.id,
        'stopped',
        'Error pulling image. Click "Reboot" to try again.',
      );
      return; // don't set host to unhealthy
    }

    let container: Docker.Container | undefined;
    try {
      await workspaceUtils.updateWorkspaceMessage(workspace.id, 'Creating container');
      container = await _createContainer(workspace);
    } catch (err: any) {
      logger.error(`Error creating container for workspace ${workspace.id}`, err);
      safeUpdateWorkspaceState(
        workspace.id,
        'stopped',
        `Error creating container${err instanceof SafeForStudentError ? `: ${err.message}` : ''}. Click "Reboot" to try again.`,
      );
      return; // don't set host to unhealthy
    }

    try {
      if (!(await _startContainer(workspace, container))) {
        await killAndRemoveWorkspace(workspace.id, container);
        return;
      }
      await _checkServer(workspace);
      debug(`init: container initialized for workspace_id=${workspace.id}`);

      // Before we transition this workspace to running, check that the container
      // we just launched is the same one that this workspace is still assigned to.
      // We check both the launch_uuid and the version to catch race conditions:
      //
      // - launch_uuid changes when a workspace is rebooted
      // - version changes when a workspace is reset
      //
      // If either has changed, the workspace was relaunched/reset while we were
      // initializing it, and we should abandon this container.
      //
      // We don't have to explicitly kill the container here - our usual
      // background maintenance processes will soon notice that this container
      // should not be running on this host and kill it.
      const hostname = await sqldb.runInTransactionAsync(async () => {
        const currentWorkspace = await sqldb.queryRow(
          sql.select_and_lock_workspace,
          { workspace_id: workspace.id },
          WorkspaceRowSchema,
        );
        const current_launch_uuid = currentWorkspace.launch_uuid;
        const current_version = currentWorkspace.version;

        // Check if the launch_uuid has changed (workspace was rebooted)
        if (current_launch_uuid !== workspace.launch_uuid) {
          logger.info(
            `Abandoning container for workspace ${workspace.id}: relaunched with launch_uuid ${current_launch_uuid}`,
          );
          return null;
        }

        // Check if the version has changed (workspace was reset)
        if (current_version !== workspace.version) {
          logger.info(
            `Abandoning container for workspace ${workspace.id}: version changed from ${workspace.version} to ${current_version}`,
          );
          return null;
        }

        const hostname = `${workspace_server_settings.server_to_container_hostname}:${workspace.launch_port}`;
        await sqldb.execute(sql.update_workspace_hostname, {
          workspace_id: workspace.id,
          hostname,
        });
        return hostname;
      });

      // If we successfully updated the workspace's hostname, we can transition
      // it to running. Note that this MUST be done outside of the above transaction,
      // since this send a websocket message to the client to make it load the
      // workspace. If we do this inside the transaction, there's a chance that the
      // websocket message will reach the client before the state change is committed,
      // which would cause the client to try to load the workspace before it's ready.
      if (hostname) {
        await workspaceUtils.updateWorkspaceState(workspace.id, 'running');
      }
    } catch (err) {
      logger.error(`Error starting container for workspace ${workspace.id}`, err);
      safeUpdateWorkspaceState(
        workspace.id,
        'stopped',
        'Error starting container. Click "Reboot" to try again.',
      );

      // Immediately kill and remove the container, which will flush any
      // logs to S3 for better debugging.
      await killAndRemoveWorkspace(workspace.id, container);

      // Don't set host to unhealthy.
      return;
    }
  } catch (err: any) {
    logger.error(`Error initializing workspace ${workspace_id}; marking self as unhealthy`);
    await markSelfUnhealthy(err);
  }
}

async function sendGradedFilesArchive(workspace_id: string | number, res: Response) {
  const workspace = await _getWorkspace(workspace_id);
  const { workspace_graded_files } = await _getWorkspaceSettings(workspace_id);
  const timestamp = new Date().toISOString().replaceAll(/[-T:.]/g, '-');
  const zipName = `${workspace.remote_name}-${timestamp}.zip`;
  const workspaceDir = path.join(config.workspaceHostHomeDirRoot, workspace.remote_name, 'current');

  await using gradedFiles = await workspaceUtils
    .openWorkspaceGradedFiles(workspaceDir, workspace_graded_files, {
      maxFiles: config.workspaceMaxGradedFilesCount,
      maxSize: config.workspaceMaxGradedFilesSize,
    })
    .catch((err: Error) => {
      res.status(500).send(err.message);
      return null;
    });
  if (gradedFiles == null) return;

  // Stream the archive back to the client as it's generated.
  res.attachment(zipName).status(200);
  await workspaceUtils.writeWorkspaceGradedFilesArchive(gradedFiles, res);
}

async function sendLogs(workspaceId: string | number, res: Response) {
  try {
    const workspace = await _getWorkspace(workspaceId);
    const container = await _getDockerContainerByLaunchUuid(workspace.launch_uuid);
    const logs = await container.logs({
      stdout: true,
      stderr: true,
      timestamps: true,
      // This should give us a reasonable bound on the worst-case performance.
      tail: 50000,
    });
    const parsedLogs = parseDockerLogs(logs);
    res.status(200).send(parsedLogs);
  } catch (err) {
    logger.error('Error getting container logs', err);
    Sentry.captureException(err);
    res.status(500).send();
  }
}

async function flushLogsToS3(container: Docker.Container) {
  if (!config.workspaceLogsS3Bucket) return;

  // Read all data from the container's labels instead of trying to look it up
  // in the database, as some things (namely the version) may have changed.
  const containerInfo = await container.inspect();

  const workspaceId = containerInfo.Config.Labels['prairielearn.workspace-id'];
  const courseId = containerInfo.Config.Labels['prairielearn.course-id'];
  const institutionId = containerInfo.Config.Labels['prairielearn.institution-id'];
  // We use the version recorded in the container labels instead of in the
  // workspace row from the database. We might be flushing these logs sometime
  // after the workspace has been relaunched in a new version, and we want to
  // associate the logs with the correct (older) version.
  const version = containerInfo.Config.Labels['prairielearn.workspace-version'];

  // For any container versions A and B, if A < B, then the `StartedAt` date for A
  // should be before the `StartedAt` date for B. This means that we can use the
  // date for ordering of logs from different versions.
  const startedAt = containerInfo.State.StartedAt;

  const logs = await container.logs({
    stdout: true,
    stderr: true,
    timestamps: true,
    // This should give us a reasonable bound on the worst-case performance.
    tail: 50000,
  });
  const parsedLogs = parseDockerLogs(logs);

  const key = `${workspaceId}/${version}/${startedAt}.log`;
  const tags = {
    WorkspaceId: workspaceId,
    CourseId: courseId,
    InstitutionId: institutionId,
  };

  const s3 = new S3(makeS3ClientConfig({ maxAttempts: 3 }));
  await new Upload({
    client: s3,
    params: {
      Bucket: config.workspaceLogsS3Bucket,
      Key: key,
      Body: parsedLogs,
      Tagging: new URLSearchParams(tags).toString(),
    },
  }).done();
}
