import { z } from 'zod';

import {
  ConfigLoader,
  makeConductorConfigSource,
  makeFileConfigSource,
  makeImdsConfigSource,
  makeKmsConfigSource,
  makeSecretsManagerConfigSource,
} from '@prairielearn/config';
import { logger } from '@prairielearn/logger';

import { getActiveKey } from './key-ring.js';
import { EXAMPLE_COURSE_PATH, TEST_COURSE_PATH } from './paths.js';

const DEV_MODE = process.env.NODE_ENV !== 'production';

const TokenPricingSchema = z.object({
  input: z.number().nonnegative(),
  cachedInput: z.number().nonnegative(),
  cacheWrite: z.number().nonnegative(),
  output: z.number().nonnegative(),
});

const CreditPoolLimitRangeSchema = z
  .object({
    minMilliDollars: z.number().int(),
    maxMilliDollars: z.number().int(),
  })
  .refine(({ minMilliDollars, maxMilliDollars }) => minMilliDollars <= maxMilliDollars, {
    message: 'minMilliDollars must be less than or equal to maxMilliDollars',
  });

function makeKeyRingSchema(keySchema: z.ZodString) {
  const nonemptyArraySchema = z
    .array(keySchema)
    .min(1)
    .refine((keys): keys is [string, ...string[]] => keys.length > 0);
  return z
    .union([keySchema, nonemptyArraySchema])
    .transform((keys): [string, ...string[]] => (typeof keys === 'string' ? [keys] : keys));
}

const KeyRingSchema = makeKeyRingSchema(z.string());
const DatabaseEncryptionKeyRingSchema = makeKeyRingSchema(z.string().regex(/^[0-9a-f]{64}$/i));

// startsWith replaces Zod's URL format, so restore it for generated JSON Schema.
const HttpsUrlSchema = z.url().startsWith('https://').meta({ format: 'uri' });

export const STANDARD_COURSE_DIRS = [
  '/course',
  '/course2',
  '/course3',
  '/course4',
  '/course5',
  '/course6',
  '/course7',
  '/course8',
  '/course9',
];

const SandboxBaseDomainSchema = z
  .string()
  .regex(
    /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/,
  )
  .nullable()
  .default(null);

export const ConfigSchema = z.object({
  postgresqlUser: z.string().default('postgres'),
  postgresqlPassword: z.string().nullable().default(null),
  postgresqlDatabase: z.string().default('postgres'),
  postgresqlHost: z.string().default('localhost'),
  postgresqlPoolSize: z.number().default(100),
  postgresqlIdleTimeoutMillis: z.number().default(30_000),
  postgresqlSsl: z
    .union([
      z.boolean(),
      // A subset of the options that can be provided to the `TLSSocket` constructor.
      // https://node-postgres.com/features/ssl
      z
        .object({
          rejectUnauthorized: z.boolean().default(true),
          ca: z
            .string()
            .nullish()
            .transform((x) => x ?? undefined),
          key: z
            .string()
            .nullish()
            .transform((x) => x ?? undefined),
          cert: z
            .string()
            .nullish()
            .transform((x) => x ?? undefined),
        })
        .strict(),
    ])
    .default(false),
  namedLocksRenewIntervalMs: z.number().default(60_000),
  courseDirs: z
    .array(z.string())
    .default([...STANDARD_COURSE_DIRS, EXAMPLE_COURSE_PATH, TEST_COURSE_PATH]),
  courseRepoDefaultBranch: z.string().default('master'),
  assetsPrefix: z
    .string()
    .default('/assets')
    .refine((s) => s.startsWith('/') && !s.endsWith('/'), {
      message: 'must be an absolute path and not end with a slash',
    }),
  /**
   * Root directory for course repositories on disk. The default is appropriate
   * for production; for local development you typically want to set this to
   * the directory that contains your test course(s).
   */
  coursesRoot: z.string().default('/data1/courses'),
  /** Set to null or '' to disable Redis. */
  redisUrl: z.string().nullable().default('redis://localhost:6379/'),
  /**
   * Used when nonVolatileCacheType is set to redis. If configured, should
   * not evict data when facing memory pressure. The instance should be
   * appropriately sized such that it will not run out of memory during
   * normal usage.
   */
  nonVolatileRedisUrl: z.string().nullable().default('redis://localhost:6379'),
  logFilename: z.string().default('server.log'),
  logErrorFilename: z.string().nullable().default(null),
  /** Sets the default user UID in development. */
  authUid: z.string().nullable().default('dev@example.com'),
  /** Sets the default user name in development. */
  authName: z.string().nullable().default('Dev User'),
  /** Sets the default user UIN in development. */
  authUin: z.string().nullable().default('000000000'),
  /** Sets the default user email in development. */
  authEmail: z.string().nullable().default('dev@example.com'),
  authnCookieMaxAgeMilliseconds: z.number().default(30 * 24 * 60 * 60 * 1000),
  /**
   * How long a session should be kept alive in the session store.
   */
  sessionStoreExpireSeconds: z.number().default(30 * 24 * 60 * 60),
  /**
   * Used to determine how often the session will have its expiration time
   * automatically extended. The session will be extended if the session is
   * set to expire within the next `expireSeconds - throttleSeconds`. For
   * instance, if `sessionStoreExpireSeconds = 24 * 60 * 60` (24 hours) and
   * `sessionStoreAutoExtendThrottleSeconds = 1 * 60 * 60` (1 hour), then the
   * session will be extended if it is set to expire within the next 23 hours.
   *
   * Another way to think about this is that, assuming frequent user activity,
   * the session will be extended roughly every hour.
   *
   * See the full implementation of this in `server.js`.
   *
   * This should most likely be set to a value that's significantly smaller than
   * `sessionStoreExpireSeconds` to ensure that users don't unexpectedly find
   * themselves logged out. The default (1 hour) was chosen to complement the
   * default session duration of 30 days.
   */
  sessionStoreAutoExtendThrottleSeconds: z.number().default(1 * 60 * 60),
  sessionCookieSameSite: z
    .union([z.boolean(), z.enum(['none', 'lax', 'strict'])])
    .default(DEV_MODE ? 'lax' : 'none'),
  cookieDomain: z.string().nullable().default(null),
  serverType: z.enum(['http', 'https']).default('http'),
  serverPort: z.string().default('3000'),
  serverTimeout: z.number().default(10 * 60 * 1000), // 10 minutes
  /**
   * How many milliseconds to wait before destroying a socket that is being
   * kept alive. This should always be greater than the timeout at the load
   * balancer. The default here works for AWS ALBs, where the default timeout is
   * 60 seconds. This should be adjusted appropriately for other load balancers.
   */
  serverKeepAliveTimeout: z.number().default(65 * 1000),
  /**
   * Should be set to the hostname that the server is running on, e.g.
   * `https://us.prairielearn.com`.
   */
  serverCanonicalHost: z.string().nullable().default(null),
  /** Cloudflare Browser Run account and API token for printing. */
  printingCloudflareAccountId: z.string().nullable().default(null),
  printingCloudflareApiToken: z.string().nullable().default(null),
  /** Override the database-derived Redis namespace when hosts use different aliases for the same database. */
  printExportQueuePrefix: z.string().nullable().default(null),
  /** Whether this host renders queued print exports. Requires Chromium or Cloudflare credentials. */
  printExportWorkerActive: z.boolean().default(true),
  runMigrations: z.boolean().default(true),
  runBatchedMigrations: z.boolean().default(true),
  /**
   * Controls how long a single iteration of batched migration execution will
   * run for.
   */
  batchedMigrationsWorkDurationMs: z.number().default(60_000),
  /**
   * Controls how long the batched migrations runner will wait before checking if
   * more work is available.
   */
  batchedMigrationsSleepDurationMs: z.number().default(30_000),
  sslCertificateFile: z.string().default('/etc/pki/tls/certs/localhost.crt'),
  sslKeyFile: z.string().default('/etc/pki/tls/private/localhost.key'),
  sslCAFile: z.string().default('/etc/pki/tls/certs/server-chain.crt'),
  fileUploadMaxBytes: z.number().default(1e7),
  fileUploadMaxFiles: z.number().default(20),
  fileUploadMaxParts: z.number().default(1000),
  fileStoreS3Bucket: z
    .string()
    .nullable()
    .default(DEV_MODE ? 'file-store' : null),
  fileStoreStorageTypeDefault: z.enum(['S3', 'FileSystem']).default('S3'),
  cronActive: z.boolean().default(true),
  /**
   * A list of cron job names that should be run. If this is set to a non-null
   * value, only the cron jobs in this list will execute.
   */
  cronEnabledJobs: z.array(z.string()).nullable().default(null),
  /**
   * A list of cron job names that should not be run. If this is set to a non-null
   * value, any cron jobs in this list will not execute.
   */
  cronDisabledJobs: z.array(z.string()).nullable().default(null),
  cronOverrideAllIntervalsSec: z.number().nullable().default(null),
  cronIntervalAutoFinishExamsSec: z.number().default(10 * 60),
  cronIntervalErrorAbandonedJobsSec: z.number().default(10 * 60),
  cronIntervalExternalGraderLoadSec: z.number().default(8),
  cronIntervalServerLoadSec: z.number().default(8),
  cronIntervalServerUsageSec: z.number().default(8),
  cronIntervalCalculateAssessmentQuestionStatsSec: z.number().default(10 * 60),
  cronIntervalWorkspaceTimeoutStopSec: z.number().default(60),
  cronIntervalWorkspaceTimeoutWarnSec: z.number().default(60),
  cronIntervalWorkspaceHostLoadsSec: z.number().default(10),
  cronIntervalWorkspaceHostTransitionsSec: z.number().default(10),
  cronIntervalChunksHostAutoScalingSec: z.number().default(10),
  cronIntervalCleanTimeSeriesSec: z.number().default(10 * 60),
  cronIntervalFetchNewsItemsSec: z.number().default(5 * 60),
  cronDailySec: z.number().default(8 * 60 * 60),
  /**
   * Controls how much history is retained when removing old rows
   * from the `time_series` table in the database.
   */
  timeSeriesRetentionPeriodSec: z.number().default(24 * 60 * 60),
  /**
   * Configures how often Node metrics are computed and reported to Cloudwatch.
   * Set to `null` to disable Node metric reporting.
   */
  nodeMetricsIntervalSec: z.number().default(5),
  autoFinishAgeMins: z.number().default(6 * 60),
  // TODO: tweak this value once we see the data from #2267
  questionTimeoutMilliseconds: z.number().default(10000),
  /**
   * Ordered signing key ring. The first key signs new artifacts and all keys
   * are accepted for verification.
   */
  secretKey: KeyRingSchema.prefault('THIS_IS_THE_SECRET_KEY'),
  /**
   * Ordered storage encryption key ring. The first key encrypts new data and
   * all keys are available to decrypt existing data.
   */
  databaseEncryptionKey: DatabaseEncryptionKeyRingSchema.prefault('0'.repeat(64)),
  // Slack webhook URLs contain credentials and must be handled as secrets.
  slackOpsWebhookUrl: z.string().nullable().default(null),
  slackCourseRequestWebhookUrl: z.string().nullable().default(null),
  /** Slack invitation shown to course staff in the Get help dialog. */
  supportSlackUrl: HttpsUrlSchema.nullable().default(null),
  /** Zoom office-hours link shown to course staff in the Get help dialog. */
  supportOfficeHoursUrl: HttpsUrlSchema.nullable().default(null),
  githubClientToken: z.string().nullable().default(null),
  githubCourseOwner: z.string().default('PrairieLearn'),
  githubCourseTemplate: z.string().default('pl-template'),
  githubMachineTeam: z.string().default('machine'),
  githubMachineUser: z.string().nullable().default(null),
  /**
   * Custom SSH command used for git operations (clone, fetch, push).
   * Set to `ssh -o StrictHostKeyChecking=accept-new` to automatically
   * accept host keys for new hosts without manual intervention.
   */
  gitSshCommand: z.string().nullable().default(null),
  externalGradingUseAws: z.boolean().default(false),
  externalGradingJobsQueueName: z.string().default('grading_jobs_dev'),
  externalGradingResultsQueueName: z.string().default('grading_results_dev'),
  externalGradingJobsDeadLetterQueueName: z.string().nullable().default(null),
  externalGradingResultsDeadLetterQueueName: z.string().nullable().default(null),
  externalGradingAutoScalingGroupName: z.string().nullable().default(null),
  externalGradingS3Bucket: z.string().default('prairielearn.dev.grading'),
  externalGradingDefaultTimeout: z.number().default(30), // seconds
  externalGradingMaximumTimeout: z.number().default(60 * 10), // seconds
  externalGradingLoadAverageIntervalSec: z.number().default(30),
  externalGradingHistoryLoadIntervalSec: z.number().default(15 * 60),
  externalGradingCurrentCapacityFactor: z.number().default(1),
  externalGradingHistoryCapacityFactor: z.number().default(1),
  externalGradingPullImagesFromDockerHub: z.boolean().default(true),
  externalGradingEnableResults: z.boolean().default(true),
  runningInEc2: z.boolean().default(false),
  cacheImageRegistry: z.string().nullable().default(null),
  fileEditorUseGit: z.boolean().default(false),
  /**
   * The number of worker processes to spawn. If this is set to `null`, the
   * `workersPerCpu` value will be used to determine the number of workers.
   */
  workersCount: z.number().nullable().default(null),
  workersPerCpu: z.number().default(1),
  workersExecutionMode: z.enum(['container', 'native', 'disabled']).default('native'),
  workerUseQueue: z.boolean().default(true),
  workerOverloadDelayMS: z.number().default(10_000),
  /**
   * Controls how long a worker will wait for a worker to respond to a ping.
   * When deployed to EC2, this value may need to be increased to account for
   * EBS initialization, which we've observed can take a fair amount of time.
   */
  workerPingTimeoutMilliseconds: z.number().default(60_000),
  /**
   * Set this to hardcode the executor image. Note that if this is specified,
   * the provided value will be used verbatim - that is, the registry specified
   * by `cacheImageRegistry` will not be prepended. If you want to pull this image
   * from a specific registry, you should include the registry yourself.
   */
  workerExecutorImageRepository: z.string().nullable().default(null),
  /**
   * Set this to hardcode the tag of the worker executor image. This defaults to
   * `latest` in development mode and the hash of the deployed commit when
   * running in production.
   */
  workerExecutorImageTag: z.string().nullable().default(null),
  ensureExecutorImageAtStartup: z.boolean().default(false),
  groupName: z.string().default('local'),
  /**
   * Will be automatically detected when running in EC2.
   */
  instanceId: z.string().default('server'),
  /**
   * Will be automatically detected when running in EC2.
   */
  hostname: z.string().default('localhost'),
  /**
   * Controls how frequently load metrics are reported.
   */
  reportIntervalSec: z.number().default(10),
  maxResponseTimeSec: z.number().default(500),
  serverLoadAverageIntervalSec: z.number().default(30),
  serverUsageIntervalSec: z.number().default(10),
  blockedWarnEnable: z.boolean().default(false),
  blockedAtWarnEnable: z.boolean().default(false),
  blockedWarnThresholdMS: z.number().default(100),
  awsRegion: z.string().default('us-east-2'),
  /**
   * This is populated by `lib/aws.js` later.
   */
  awsServiceGlobalOptions: z.record(z.string(), z.unknown()).default({}),
  hasShib: z.boolean().default(false),
  hideShibLogin: z.boolean().default(false),
  shibLinkText: z.string().default('Sign in with Illinois'),
  shibLinkLogo: z.string().default('/images/illinois_logo.svg'),
  shibLinkColors: z
    .object({
      normal: z.object({
        background: z.string(),
        border: z.string(),
        text: z.string(),
      }),
      hover: z.object({
        background: z.string(),
        border: z.string(),
        text: z.string(),
      }),
      active: z.object({
        background: z.string(),
        border: z.string(),
        text: z.string(),
      }),
      focus: z.object({
        shadow: z.string(),
      }),
    })
    .default({
      normal: { background: '#E84A27', border: '#E84A27', text: 'white' },
      hover: { background: '#D04223', border: '#D04223', text: 'white' },
      active: { background: '#B93B1F', border: '#B93B1F', text: 'white' },
      focus: { shadow: 'rgba(255, 83, 0, 0.35)' },
    }),
  hasAzure: z.boolean().default(false),
  hasOauth: z.boolean().default(false),
  googleClientId: z.string().nullable().default(null),
  googleClientSecret: z.string().nullable().default(null),
  googleRedirectUrl: z.string().nullable().default(null),
  syncExamIdAccessRules: z.boolean().default(false),
  ptHost: z.string().default('http://localhost:4000'),
  checkAccessRulesExamUuid: z.boolean().default(false),
  questionRenderCacheType: z.enum(['none', 'redis', 'memory']).nullable().default(null),
  cacheType: z.enum(['none', 'redis', 'memory']).default('none'),
  nonVolatileCacheType: z.enum(['none', 'redis', 'memory']).default('redis'),
  cacheKeyPrefix: z
    .string()
    .default('prairielearn-cache:')
    .refine((s) => s.endsWith(':'), {
      message: 'must end with a colon (:)',
    }),
  questionRenderCacheTtlSec: z.number().default(60 * 60),
  ltiRedirectUrl: z.string().nullable().default(null),
  lti13InstancePlatforms: z
    .array(
      z.object({
        platform: z.string(),
        display_order: z.number().default(100),
        issuer_params: z.any().optional(),
        custom_fields: z.any().optional(),
      }),
    )
    .default([]),
  filesRoot: z.string().default('/files'),
  /**
   * See the Express documentation for the `trust proxy` option:
   * https://expressjs.com/en/4x/api.html#trust.proxy.options.table
   */
  trustProxy: z.union([z.boolean(), z.number(), z.string()]).default(false),
  workspaceLogsS3Bucket: z
    .string()
    .nullable()
    .default(DEV_MODE ? 'workspace-logs' : null),
  workspaceLogsFlushIntervalSec: z.number().default(60),
  /**
   * The number of days after which a workspace version's logs should no longer
   * be available. Set to `null` to disable log expiration.
   *
   * This useful when you want to configure the underlying S3 bucket to move
   * logs to cheaper storage tiers or evict them entirely after a certain
   * amount of time.
   */
  workspaceLogsExpirationDays: z.number().nullable().default(120),
  workspaceAuthzCookieMaxAgeMilliseconds: z.number().default(60 * 1000),
  /**
   * Whether workspace containers use the main application host or workspace-specific hosts.
   */
  workspaceHostMode: z.enum(['same-origin', 'cross-origin']).default('same-origin'),
  /** Base domain used for workspace hostnames in cross-origin mode. */
  workspaceSandboxBaseDomain: SandboxBaseDomainSchema,
  /**
   * Whether question content uses the main application host or variant-specific hosts.
   */
  questionHostMode: z.enum(['same-origin', 'cross-origin']).default('same-origin'),
  /**
   * Base domain used for question hostnames in cross-origin mode. This can be the same as
   * `workspaceSandboxBaseDomain`.
   */
  questionSandboxBaseDomain: SandboxBaseDomainSchema,
  workspaceJobsDirectoryOwnerUid: z.number().default(0),
  workspaceJobsDirectoryOwnerGid: z.number().default(0),
  workspaceHeartbeatIntervalSec: z.number().default(60),
  workspaceHeartbeatTimeoutSec: z.number().default(10 * 60),
  workspaceVisibilityTimeoutSec: z.number().default(30 * 60),
  workspaceLaunchedTimeoutSec: z.number().default(12 * 60 * 60),
  workspaceLaunchedTimeoutWarnSec: z.number().default(15 * 60),
  workspaceInLaunchingTimeoutSec: z.number().default(30 * 60),
  workspaceLaunchingRetryIntervalSec: z.number().default(10),
  workspaceLaunchingRetryAttempts: z.number().default(60),
  /** Enables or disables workspace creation for tests. */
  workspaceEnable: z.boolean().default(true),
  workspaceCloudWatchName: z.string().default('workspaces_local_dev'),
  workspaceLoadCapacityFactor: z.number().default(1.3),
  /**
   * Controls the desired number of workspaces per host.
   */
  workspaceLoadHostCapacity: z.number().default(40),
  workspaceLoadLaunchTemplateId: z.string().nullable().default(null),
  workspaceLoadLaunchTag: z.string().default('workspace-host'),
  workspaceHostUnhealthyTimeoutSec: z.number().default(12 * 60 * 60),
  workspaceHostLaunchTimeoutSec: z.number().default(10 * 60),
  workspaceUrlRewriteCacheMaxAgeSec: z.number().default(60 * 60),
  /**
   * Where the main server will store workspace files. In production environments,
   * this should be different from the jobs directory. This setting just exists to
   * make local development easier.
   */
  workspaceHomeDirRoot: z.string().default('/jobs/workspaces'),
  /** Controls the maximum number of allowable graded files. */
  workspaceMaxGradedFilesCount: z.number().default(100),
  /** Controls the maximum size of all graded files in bytes. */
  workspaceMaxGradedFilesSize: z.number().default(100 * 1024 * 1024),
  workspaceAutoscalingEnabled: z.boolean().default(false),

  chunksS3Bucket: z.string().default('chunks'),
  /** Enables chunk generation. */
  chunksGenerator: z.boolean().default(false),
  /** Enables chunk consumption. */
  chunksConsumer: z.boolean().default(false),
  /** Directory where chunks will be stored for a chunk consumer. */
  chunksConsumerDirectory: z.string().default('/chunks'),
  chunksMaxParallelDownload: z.number().default(20),
  chunksMaxParallelUpload: z.number().default(20),
  /** The name of the ASG for chunk servers; used to control scaling. */
  chunksAutoScalingGroupName: z.string().nullable().default(null),
  /** Used to read the appropriate request metrics from CloudWatch. */
  chunksLoadBalancerDimensionName: z.string().nullable().default(null),
  /** Used to read the appropriate request metrics from CloudWatch. */
  chunksTargetGroupDimensionName: z.string().nullable().default(null),
  /** Used to read the appropriate request metrics from CloudWatch. */
  chunksHostAutoScalingHistoryIntervalSec: z.number().default(15 * 60),
  /**
   * The number of page views per second that a single chunk server should be able to handle.
   */
  chunksPageViewsCapacityFactor: z.number().default(10),
  /**
   * The number of active workers per second that a single chunk server should be using.
   */
  chunksActiveWorkersCapacityFactor: z.number().default(2),
  /**
   * The number of requests per minute that a single chunk server should be able to handle.
   */
  chunksLoadBalancerRequestsCapacityFactor: z.number().default(1000),
  /**
   * This option may only be set to `true` if the user has obtained a contract,
   * subscription, or other agreement for the use of PrairieLearn Enterprise
   * Edition from PrairieLearn, Inc., or if the user is doing local development/testing of features
   * that use Enterprise Edition code. See the license at `ee/LICENSE` for full
   * details.
   */
  isEnterprise: z.boolean().default(false),
  /**
   * Ordered shared secret ring used to sign and verify auth JWTs exchanged
   * between PrairieLearn and PrairieTest in both directions. The first secret
   * signs new JWTs and all secrets are accepted for verification. PrairieTest
   * must be configured with the same values in the same order.
   */
  prairieTestSharedAuthSecret: KeyRingSchema.prefault('CHANGE_ME_PRAIRIE_TEST_SHARED_AUTH_SECRET'),
  openTelemetryEnabled: z.boolean().default(false),
  /**
   * Note that the `console` exporter should almost definitely NEVER be used in
   * production environments.
   */
  openTelemetryExporter: z.enum(['console', 'honeycomb', 'jaeger']).nullable().default(null),
  openTelemetryMetricExporter: z.enum(['console', 'honeycomb']).nullable().default(null),
  openTelemetryMetricExportIntervalMillis: z.number().default(30_000),
  openTelemetrySamplerType: z
    .enum(['always-on', 'always-off', 'trace-id-ratio'])
    .default('always-on'),
  /**
   * Only applies if `openTelemetrySamplerType` is `trace-id-ratio`.
   */
  openTelemetrySampleRate: z.number().default(1),
  honeycombApiKey: z.string().nullable().default(null),
  honeycombDataset: z.string().nullable().default('prairielearn-dev'),
  /**
   * Set this to enable reporting errors to Sentry.
   */
  sentryDsn: z.string().nullable().default(null),
  sentryEnvironment: z.string().default('development'),
  /**
   * HTML that will be displayed in a banner at the top of every page. Useful for
   * announcing maintenance windows, etc.
   */
  announcementHtml: z.string().nullable().default(null),
  /**
   * A Bootstrap color (`primary`, `secondary`, `warning`, etc.) for the
   * announcement banner.
   */
  announcementColor: z.string().nullable().default(null),
  /** The name of the auto scaling group that this instance is attached to, if any. */
  autoScalingGroupName: z.string().nullable().default(null),
  /** The name of an ASG lifecycle hook name to complete when launching. */
  autoScalingLaunchingLifecycleHookName: z.string().nullable().default(null),
  /** The name of an ASG lifecycle hook name to complete when terminating. */
  autoScalingTerminatingLifecycleHookName: z.string().nullable().default(null),
  serverJobHeartbeatIntervalSec: z.number().default(10),
  /**
   * Any running server job with a heartbeat that occurred more than this many
   * seconds ago will be considered abandoned. This should always be greater than
   * the configured value for `serverJobHeartbeatIntervalSec`.
   */
  serverJobsAbandonedTimeoutSec: z.number().default(30),
  devMode: z.boolean().default(DEV_MODE),
  /**
   * Whether to compile assets on the fly with esbuild instead of serving them
   * from the prebuilt `public/build` directory. Defaults to the value of `devMode`.
   */
  compiledAssetsDevMode: z.boolean().nullable().default(null),
  /** The client ID of your app in AAD; required. */
  azureClientID: z.string().default('<your_client_id>'),
  /** The reply URL registered in AAD for your app. */
  azureRedirectUrl: z.string().default('<your_redirect_url>'),
  /** Required if the redirect URL uses the HTTP protocol. */
  azureAllowHttpForRedirectUrl: z.boolean().default(false),
  /**
   * Required to encrypt cookies. Multiple key/iv pairs can be provided for key
   * rotation. The first key/iv pair will be used to encrypt cookies, but all
   * key/iv pairs will be used to attempt to decrypt cookies.
   *
   * The key must have length 32, and the iv must have length 12.
   */
  azureCookieEncryptionKeys: z
    .array(
      z.object({
        key: z.string().length(32),
        iv: z.string().length(12),
      }),
    )
    .default([]),
  azureLoggingLevel: z.enum(['error', 'warn', 'info']).default('warn'),
  features: z.record(z.string(), z.boolean()).default({}),
  /**
   * Determines if sharing validation should be performed. In essence checks
   * that:
   * - courses that use sharing configuration have the sharing feature enabled.
   * - imported questions actually exist in the system.
   * - shared questions are not renamed, deleted or have their sharing
   *   configuration changed in a way that would break sharing.
   *
   * Turned off in dev mode by default to enable successful syncs where imported
   * questions or sharing names may not exist in the local database. Must be
   * true in production for data integrity.
   */
  checkSharingOnSync: z.boolean().default(false),
  /**
   * Determines if institution names in course instance access rules should be
   * validated at sync time. This defaults to false in dev mode where institutions
   * are not set up, but should be enabled in production to help instructors
   * catch misconfigured access rules.
   */
  checkInstitutionsOnSync: z.boolean().default(false),
  /**
   * A Stripe secret key to be used for billing. Only useful for enterprise
   * installations. See https://stripe.com/docs/keys.
   */
  stripeSecretKey: z.string().nullable().default(null),
  /**
   * A secret key or ordered list of secret keys accepted when verifying Stripe
   * webhook events. Only useful for enterprise installations. See
   * https://stripe.com/docs/webhooks.
   */
  stripeWebhookSigningSecret: KeyRingSchema.nullable().prefault(null),
  /**
   * Maps a plan name ("basic", "compute", etc.) to a Stripe product ID.
   */
  stripeProductIds: z.record(z.string(), z.string()).default({}),
  /**
   * Stripe product ID for AI grading credits. Used to create checkout sessions
   * for instructor credit purchases.
   */
  stripeAiGradingCreditsProductId: z.string().nullable().default(null),
  /**
   * Whether Stripe AI grading credit refunds are enabled. When disabled,
   * refund buttons are hidden and the server rejects all refund requests.
   */
  stripeAiGradingCreditsRefundsEnabled: z.boolean().default(false),
  aiGradingOpenAiApiKey: z.string().nullable().default(null),
  aiGradingOpenAiOrganization: z.string().nullable().default(null),
  aiQuestionGenerationOpenAiApiKey: z.string().nullable().default(null),
  aiQuestionGenerationOpenAiOrganization: z.string().nullable().default(null),
  aiGradingGoogleApiKey: z.string().nullable().default(null),
  aiGradingAnthropicApiKey: z.string().nullable().default(null),
  /**
   * The hourly spending rate limit for AI grading, in US dollars.
   * This is applied per course instance.
   * Accounts for both input and output tokens.
   */
  aiGradingRateLimitDollars: z.number().default(10),
  /**
   * Infrastructure fee applied to AI grading API costs, expressed as a decimal.
   * For example, 0.2 means a 20% markup on raw API costs.
   */
  aiGradingInfrastructureFeePercent: z.number().min(0).max(1).default(0.2),
  /**
   * Minimum and maximum milli-dollar amounts enforced for admin credit pool
   * adjustments. Applied on both the client (input validation) and server
   * (trpc handler). Stored in milli-dollars to match the DB and display helpers.
   */
  aiGradingCreditPoolLimits: z
    .object({
      add: CreditPoolLimitRangeSchema,
      deduct: CreditPoolLimitRangeSchema,
      setTransferable: CreditPoolLimitRangeSchema,
      setNonTransferable: CreditPoolLimitRangeSchema.refine(
        ({ minMilliDollars }) => minMilliDollars >= 0,
        { message: 'setNonTransferable.minMilliDollars must be non-negative' },
      ),
    })
    .default({
      add: { minMilliDollars: 10, maxMilliDollars: 10_000_000 },
      deduct: { minMilliDollars: 10, maxMilliDollars: 10_000_000 },
      setTransferable: { minMilliDollars: -1_000_000_000, maxMilliDollars: 1_000_000_000 },
      setNonTransferable: { minMilliDollars: 0, maxMilliDollars: 1_000_000_000 },
    }),
  /**
   * The hourly spending rate limit for AI question generation, in US dollars.
   * Accounts for both input and output tokens.
   */
  aiQuestionGenerationRateLimitDollars: z.number().default(1),
  /**
   * The course agent's spending limits in US dollars, applied per user across courses and
   * conversations. The session limit covers fixed five-hour UTC windows and the weekly limit
   * covers seven-day windows resetting Monday at 00:00 UTC. Turn the agent off with its feature
   * flag rather than a zero limit.
   */
  courseAgentSessionLimitDollars: z.number().positive().default(2),
  courseAgentWeeklyLimitDollars: z.number().positive().default(10),
  /** What the course agent is charged for each web search command, in US dollars. */
  courseAgentWebSearchCallCostDollars: z.number().default(0.01),
  /**
   * OpenAI credentials for administrator tasks like AI-assisted course request review.
   */
  administratorOpenAiApiKey: z.string().nullable().default(null),
  administratorOpenAiOrganization: z.string().nullable().default(null),
  requireTermsAcceptance: z.boolean().default(false),
  pyroscopeEnabled: z.boolean().default(false),
  pyroscopeServerAddress: z.string().nullable().default(null),
  pyroscopeBasicAuthUser: z.string().nullable().default(null),
  pyroscopeBasicAuthPassword: z.string().nullable().default(null),
  pyroscopeTags: z.record(z.string(), z.string()).default({}),
  /**
   * Keys used to sign and verify tRPC requests. Multiple keys are supported
   * to allow for key rotation. The first key will always be used to sign
   * requests. When verifying requests, all keys will be tried in order.
   */
  trpcSecretKeys: z.string().array().nullable().default(null),
  courseFilesApiTransport: z.enum(['process', 'network']).default('process'),
  /** Should be something like `https://hostname/pl/api/trpc/course_files`. */
  courseFilesApiUrl: z.string().nullable().default(null),
  /**
   * Base URL of the course agent service (`apps/course-agent`), e.g.
   * `http://localhost:8790` in development. The course agent is unavailable
   * unless both this and `courseAgentServiceToken` are set.
   */
  courseAgentServiceUrl: z.string().nullable().default(null),
  /**
   * Bearer token that authenticates PrairieLearn to the course agent service,
   * and the service to PrairieLearn when it reports usage.
   * Must match the Cloudflare Worker's PL_SERVICE_TOKEN secret, or
   * PL_SERVICE_TOKEN in its .dev.vars file for local development. Multiple
   * tokens are supported to allow for rotation; the first token is sent to
   * the service.
   */
  courseAgentServiceToken: KeyRingSchema.nullable().prefault(null),
  /** URL of an RSS feed to display news alerts on the homepage. Set to null to disable. */
  newsFeedUrl: z.string().nullable().default(null),
  /** URL of the blog to link to from the news alert. If not set, no "View all posts" link is shown. */
  newsFeedBlogUrl: z.string().nullable().default(null),
  /**
   * List of RSS category tags to filter news items by. Only items with at least one matching category will be shown to users.
   * If no categories are specified, all items will be shown.
   */
  newsFeedCategories: z.array(z.string()).default([]),
  costPerMillionTokens: z
    .object({
      'gpt-4o-2024-11-20': TokenPricingSchema,
      'gpt-5-2025-08-07': TokenPricingSchema,
      'gpt-5.2-2025-12-11': TokenPricingSchema,
      'gpt-5.4-mini-2026-03-17': TokenPricingSchema,
      'gpt-5.4-2026-03-05': TokenPricingSchema,
      'gpt-5.6-luna': TokenPricingSchema,
      'gpt-6-luna': TokenPricingSchema,
      'gpt-6-sol': TokenPricingSchema,
      'gpt-6.1-terra': TokenPricingSchema,
      'gpt-5.6-terra': TokenPricingSchema,
      'gpt-5.6-sol': TokenPricingSchema,
      'gpt-6-astra': TokenPricingSchema,
      'gemini-3.8-flash': TokenPricingSchema,
      'gemini-3.5-flash': TokenPricingSchema,
      'gemini-3-flash-preview': TokenPricingSchema,
      'gemini-3.1-pro-preview': TokenPricingSchema,
      'claude-haiku-4-5': TokenPricingSchema,
      'claude-sonnet-5': TokenPricingSchema,
      'claude-sonnet-4-6': TokenPricingSchema,
      'claude-opus-5': TokenPricingSchema,
      'claude-opus-4-7': TokenPricingSchema,
      'claude-fable-5-1': TokenPricingSchema,
    })
    .default({
      // Prices current as of 2026-09-26. Values obtained from
      // https://developers.openai.com/api/docs/pricing
      'gpt-4o-2024-11-20': { input: 2.5, cachedInput: 1.25, cacheWrite: 0, output: 10 },
      'gpt-5-2025-08-07': { input: 1.25, cachedInput: 0.125, cacheWrite: 0, output: 10 },
      'gpt-5.2-2025-12-11': { input: 1.75, cachedInput: 0.175, cacheWrite: 0, output: 14 },
      'gpt-5.4-mini-2026-03-17': { input: 0.75, cachedInput: 0.075, cacheWrite: 0, output: 4.5 },
      'gpt-5.4-2026-03-05': { input: 2.5, cachedInput: 0.25, cacheWrite: 0, output: 15 },
      'gpt-5.6-luna': { input: 0.2, cachedInput: 0.02, cacheWrite: 0.25, output: 1.2 },
      'gpt-5.6-terra': { input: 2, cachedInput: 0.2, cacheWrite: 2.5, output: 12 },
      'gpt-5.6-sol': { input: 4, cachedInput: 0.4, cacheWrite: 5, output: 20 },
      'gpt-6-astra': { input: 10, cachedInput: 1, cacheWrite: 12.5, output: 50 },
      'gpt-6-luna': { input: 0.1, cachedInput: 0.01, cacheWrite: 0.125, output: 0.5 },
      'gpt-6-sol': { input: 2, cachedInput: 0.2, cacheWrite: 2.5, output: 10 },
      // https://developers.openai.com/api/docs/models/gpt-6.1-terra#pricing
      'gpt-6.1-terra': { input: 1, cachedInput: 0.05, cacheWrite: 1.25, output: 5 },

      // Prices current as of 2026-09-05. Values obtained from
      // https://ai.google.dev/gemini-api/docs/pricing
      // Google does not charge for cache writes.
      'gemini-3.8-flash': { input: 0.75, cachedInput: 0.075, cacheWrite: 0, output: 3.75 },
      'gemini-3.5-flash': { input: 1.5, cachedInput: 0.15, cacheWrite: 0, output: 9 },
      'gemini-3-flash-preview': { input: 0.5, cachedInput: 0.05, cacheWrite: 0, output: 3 },
      'gemini-3.1-pro-preview': { input: 2, cachedInput: 0.2, cacheWrite: 0, output: 12 },

      // Prices current as of 2026-09-05. Values obtained from
      // https://claude.com/pricing#api
      // Anthropic charges 1.25x the input price for cache writes.
      'claude-haiku-4-5': { input: 1, cachedInput: 0.1, cacheWrite: 1.25, output: 5 },
      'claude-sonnet-5': { input: 2, cachedInput: 0.2, cacheWrite: 2.5, output: 10 },
      'claude-sonnet-4-6': { input: 3, cachedInput: 0.3, cacheWrite: 3.75, output: 15 },
      'claude-opus-5': { input: 5, cachedInput: 0.5, cacheWrite: 6.25, output: 25 },
      'claude-opus-4-7': { input: 5, cachedInput: 0.5, cacheWrite: 6.25, output: 25 },
      'claude-fable-5-1': { input: 10, cachedInput: 0.25, cacheWrite: 12.5, output: 50 },
    }),
  exampleCoursePath: z.string().default('./exampleCourse'),
});

export type Config = z.infer<typeof ConfigSchema>;

const loader = new ConfigLoader(ConfigSchema);

export const config = loader.config;

export async function loadConfig(paths: string[]) {
  await loader.loadAndValidate([
    makeConductorConfigSource({ portConfigKey: 'serverPort' }),
    ...paths.map((path) => makeFileConfigSource(path)),
    makeImdsConfigSource(),
    makeSecretsManagerConfigSource('ConfSecret'),
    makeKmsConfigSource(),
  ]);

  const { printingCloudflareAccountId: accountId, printingCloudflareApiToken: apiToken } = config;
  if ((accountId !== null || apiToken !== null) && (!accountId || !apiToken)) {
    throw new Error(
      'printingCloudflareAccountId and printingCloudflareApiToken must both be set to use Cloudflare Browser Run',
    );
  }

  if (config.questionRenderCacheType !== null) {
    logger.warn(
      'The field "questionRenderCacheType" is deprecated. Please move the cache type configuration to the field "cacheType".',
    );
    config.cacheType = config.questionRenderCacheType;
  }

  // `cookieDomain` defaults to null, so we can't do these checks via `refine()`
  // since we parse the schema to get defaults. Instead, we do the checks here
  // after the config has been completely loaded.
  if (!DEV_MODE) {
    if (!config.cookieDomain) {
      throw new Error('cookieDomain must be set in production environments');
    }

    if (!config.cookieDomain.startsWith('.')) {
      throw new Error('cookieDomain must start with a dot, e.g. ".example.com"');
    }

    const defaultKey = ConfigSchema.parse({}).databaseEncryptionKey;
    if (config.databaseEncryptionKey.includes(getActiveKey(defaultKey))) {
      throw new Error(
        'databaseEncryptionKey must be set to a secure value in production environments',
      );
    }
  }

  if (config.courseFilesApiTransport === 'network' && !config.trpcSecretKeys?.length) {
    throw new Error('trpcSecretKeys must be set when courseFilesApiMode is "network"');
  }

  validateSandboxHosts(config, {
    hostModeKey: 'workspaceHostMode',
    baseDomainKey: 'workspaceSandboxBaseDomain',
  });
  validateSandboxHosts(config, {
    hostModeKey: 'questionHostMode',
    baseDomainKey: 'questionSandboxBaseDomain',
  });
}

function validateSandboxHosts(
  config: Config,
  {
    hostModeKey,
    baseDomainKey,
  }: {
    hostModeKey: 'workspaceHostMode' | 'questionHostMode';
    baseDomainKey: 'workspaceSandboxBaseDomain' | 'questionSandboxBaseDomain';
  },
) {
  if (config[hostModeKey] !== 'cross-origin') return;

  const sandboxDomain = config[baseDomainKey]?.toLowerCase();
  if (!sandboxDomain) {
    throw new Error(`${baseDomainKey} must be set when ${hostModeKey} is "cross-origin"`);
  }
  if (!config.serverCanonicalHost) {
    throw new Error(`serverCanonicalHost must be set when ${hostModeKey} is "cross-origin"`);
  }

  const cookieDomain = config.cookieDomain?.replace(/^\./, '').toLowerCase();
  if (
    cookieDomain &&
    (sandboxDomain === cookieDomain || sandboxDomain.endsWith(`.${cookieDomain}`))
  ) {
    throw new Error(`${baseDomainKey} must not be covered by cookieDomain`);
  }

  // Sandbox hosts must not be same-site with PrairieLearn. An exact check would need the
  // Public Suffix List, and bundling it made startup fail once the sandbox domain itself was
  // listed. Rejecting anything under the application host's parent domain (for example,
  // ws.prairielearn.com for us.prairielearn.com) catches realistic misconfigurations.
  const applicationHost = new URL(config.serverCanonicalHost).hostname.toLowerCase();
  const applicationHostLabels = applicationHost.split('.');
  const applicationParentDomain =
    applicationHostLabels.length > 2 ? applicationHostLabels.slice(1).join('.') : applicationHost;
  if (
    sandboxDomain === applicationParentDomain ||
    sandboxDomain.endsWith(`.${applicationParentDomain}`) ||
    applicationHost.endsWith(`.${sandboxDomain}`)
  ) {
    throw new Error(`${baseDomainKey} must not share a parent domain with serverCanonicalHost`);
  }
}

export function resetConfig() {
  loader.reset();
}

export interface ResLocalsConfig {
  urlPrefix: string;
  navbarType: 'plain' | 'student' | 'instructor' | 'public';
}

export function setLocalsFromConfig(locals: Partial<ResLocalsConfig>) {
  locals.urlPrefix = '/pl';
  locals.navbarType = 'plain';
}
