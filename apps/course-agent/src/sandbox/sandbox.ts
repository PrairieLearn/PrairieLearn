import { Buffer } from 'node:buffer';

import {
  DirectoryBackup,
  type DirectoryBackupRecord,
  Files,
  SandboxFileError,
} from '@cloudflare/sandbox';
// `this.ctx.exports` is a Sentry proxy, and Container methods reject proxied Fetchers, so the
// loopback bindings handed to the container come from the module's own `exports`.
// https://github.com/getsentry/sentry-javascript/issues/27091
import { DurableObject, WorkerEntrypoint, exports as workerExports } from 'cloudflare:workers';
import { z } from 'zod';

import { SKILLS_TAR_GZ_BASE64 } from '@prairielearn/course-agent-skills/archive';
import {
  MAX_REVIEW_BYTES,
  MAX_REVIEW_FILE_BYTES,
  type ReviewSnapshot,
  ReviewSnapshotSchema,
} from '@prairielearn/course-agent-types';

import {
  type Attachment,
  UPLOADS_DIR,
  attachmentPath,
  uploadKey,
} from '../conversation/attachments.js';
import {
  buildPlTargetUrl,
  isPublicPreviewAssetPath,
  parsePreviewPath,
  sanitizePreviewResponse,
} from '../conversation/question-preview.js';
import { logEvent, reportError } from '../monitoring.js';

import { codexRequestKind, modelRequestRefusal, prepareSearchRequest } from './model-requests.js';

const SESSION = '/workspace/session';
// Downloaded course data and the agent's analysis scripts.
const COURSE_DATA = `${SESSION}/course-data`;
// Installed by the image from container/codex-config.toml.
const CODEX_CONFIG = '/etc/course-agent/codex-config.toml';
// The image's unprivileged user. Checkpoints record file ownership by ID, so the ID must not change.
const AGENT_USER = 'agent';
const AGENT_UID_GID = '1000:1000';
const NATIVE_PORT = 4500;
// Local reviews diff against this ref, which tracks the contents PrairieLearn has saved.
const LOCAL_SAVED_REF = 'refs/prairielearn/saved';
// SIGKILL takes effect asynchronously, and a killed process stays listed as a zombie until its
// parent reaps it. The runner's parent is the container runtime, which may not reap it while no
// Durable Object awaits its exit. Zombies cannot run, so wait only for live processes to exit.
// Killing again on each pass also catches processes forked while the previous kill ran.
const STOP_AGENT_PROCESSES = `
deadline=$(($(date +%s) + 10))
while :; do
  pkill -KILL -u 1000
  [ "$?" -le 1 ] || exit 2
  live=$(ps -u 1000 -o pid=,stat=,comm= | awk '$2 !~ /^Z/')
  [ -z "$live" ] && exit 0
  if [ "$(date +%s)" -ge "$deadline" ]; then
    echo "Agent processes still running: $live" >&2
    exit 1
  fi
  sleep 0.1
done`;

// Git checks out a large course's files about twice as fast to ext4 in an image file as to the
// container's btrfs disk, and then the checkout is limited by the CPU (see PARALLEL_CHECKOUT). The
// image holds the whole workspace because a checkpoint leaves out the contents of mounts inside it.
// It is sparse and leaves 2 GiB of the disk free, so a full workspace gets ENOSPC rather than I/O
// errors. Without NOCOW and direct I/O, writes are cached twice, which was slower and hung some
// sandboxes. Prints `ext4`, or `disk` if the workspace is on the disk directly.
const MOUNT_WORKSPACE_FILESYSTEM = `
set -e
workspace=$1
image=/var/tmp/workspace.img
reserve=$((2 * 1024 * 1024 * 1024))
mkdir "$workspace"
size=$(($(df --output=avail -B1 /var/tmp | tail -n 1) - reserve))
device=
if [ "$size" -ge "$reserve" ] &&
  install -m 600 /dev/null "$image" &&
  chattr +C "$image" &&
  truncate -s "$size" "$image" &&
  mkfs.ext4 -q -F -m 0 -E lazy_itable_init=1,lazy_journal_init=1 "$image" &&
  device=$(losetup --find --show --direct-io=on "$image") &&
  mount -o noatime,nosuid,nodev "$device" "$workspace"; then
  rmdir "$workspace/lost+found"
  echo ext4
else
  [ -z "$device" ] || losetup -d "$device" || true
  rm -f "$image"
  echo disk
fi
chown 1000:1000 "$workspace"`;

// One checkout worker per vCPU. TAM 212's checkout took 5.6 s with one vCPU and 3.3 s with four.
const PARALLEL_CHECKOUT = ['-c', 'checkout.workers=0'];

/** Changes the agent can fix itself, as opposed to sandbox faults that need reporting. */
class UnsupportedReviewError extends Error {}

/** A container command that exited unsuccessfully, keeping its exit code for callers to inspect. */
class SandboxCommandError extends Error {
  constructor(
    message: string,
    readonly exitCode: number,
  ) {
    super(message);
  }
}

/**
 * The agent may fetch the branch without merging it. Diffing against the fetched tip would
 * propose reverting the newer upstream files, so diff against what the checkout is based on.
 */
async function githubReviewBase(git: (...args: string[]) => Promise<string>, branch: string) {
  try {
    return (await git('merge-base', 'HEAD', `refs/remotes/origin/${branch}`)).trim();
  } catch (error) {
    // Exit status 1 means no common ancestor is visible: the shallow clone's fetch depth hid it,
    // or the branch's history was rewritten. Other failures are faults, not the agent's to fix.
    if (!(error instanceof SandboxCommandError) || error.exitCode !== 1) throw error;
    throw new UnsupportedReviewError(
      `Your checkout shares no visible history with origin/${branch}. Run git fetch --unshallow origin ${branch}; if that does not help, the branch was rewritten, so rebase your commits onto origin/${branch}. Then submit again.`,
    );
  }
}

export type CourseSource =
  | { type: 'github'; repository: string; branch: string }
  | { type: 'local'; archiveKey: string; directory: string };

/** How a new sandbox got its course files, and how long each step took. */
type CourseFilesSource =
  | { source: 'local' }
  // `snapshotMs` is null when no snapshot was saved from this clone.
  | { source: 'clone'; cloneMs: number; snapshotMs: number | null }
  | { source: 'snapshot'; restoreMs: number; fetchMs: number; checkoutMs: number };

// Saving and restoring each took about 4 seconds for a 370 MB repository in local testing. A
// transfer that stalls must not hold up the conversation, which can start without a snapshot.
const SNAPSHOT_TRANSFER_TIMEOUT_MS = 2 * 60 * 1000;
// A snapshot older than this is replaced by a fresh clone. Otherwise each conversation would fetch
// everything the branch gained since the first save, and the snapshot would keep files the course
// has since deleted indefinitely. The `repository-snapshots/` lifecycle rule must be longer.
const SNAPSHOT_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;

/** A course's snapshot record, as a new sandbox found it before restoring or cloning. */
interface RepositorySnapshotLookup {
  key: string;
  /** Null when no snapshot has been saved. */
  saved: { etag: string; uploaded: Date; backup: DirectoryBackupRecord } | null;
}

/**
 * Where the record of a snapshot is stored. The archive library names each archive itself, so a
 * new sandbox finds its archive through this record.
 *
 * A snapshot belongs to one course. Repository names can change hands: if another course's
 * repository later took this name, a record found by name alone would hand that course this
 * one's files. The repository name is used exactly as configured, because a snapshot's remote URL
 * carries the spelling it was cloned with and the GitHub proxy accepts only the spelling of the
 * conversation it serves.
 */
function repositorySnapshotKey(
  courseId: string,
  { repository, branch }: { repository: string; branch: string },
) {
  return `repository-snapshots/${courseId}/${repository}@${branch}.json`;
}

// The named types ctx.container.start() accepts (it rejects `basic`), or a custom size as JSON.
// https://developers.cloudflare.com/containers/configuration/scheduling-policy/#choose-an-instance-size-at-runtime
const InstanceSchema = z.union([
  z.enum(['lite', 'standard-1', 'standard-2', 'standard-3', 'standard-4']),
  z.strictObject({
    vcpu: z.number().positive(),
    memoryMib: z.number().int().positive(),
    diskMb: z.number().int().positive(),
  }),
]);

function parseInstance(value: string) {
  return InstanceSchema.parse(value.startsWith('{') ? JSON.parse(value) : value);
}

// Cloudflare's maximum time a container can stay disconnected from its Durable Object.
// AGENT_TURN_SECONDS + USER_IDLE_SECONDS must fit within it.
const MAX_CONTAINER_INACTIVITY_SECONDS = 6 * 60 * 60;

/** Read-only access to the bound repository; the container never receives the GitHub token. */
export class CourseAgentGitHubOutbound extends WorkerEntrypoint<
  Env & { GITHUB_READ_TOKEN?: string },
  { repository: string }
> {
  override async fetch(request: Request) {
    const url = new URL(request.url);
    if (url.hostname !== 'repository.internal') return new Response('Forbidden', { status: 403 });
    if (!this.env.GITHUB_READ_TOKEN) {
      return new Response('Repository access is not configured', { status: 503 });
    }
    // GET info/refs supports clone, fetch, pull, and ls-remote.
    // POST git-upload-pack supports downloading objects for clone, fetch, and pull.
    // Only this repository is allowed; push (git-receive-pack) and GitHub APIs are denied.
    const path = `/${this.ctx.props.repository}.git`;
    const discovery =
      request.method === 'GET' &&
      url.pathname === `${path}/info/refs` &&
      url.search === '?service=git-upload-pack';
    const read =
      request.method === 'POST' && url.pathname === `${path}/git-upload-pack` && !url.search;
    if (!discovery && !read) return new Response('Forbidden', { status: 403 });
    const target = new URL(url.pathname + url.search, 'https://github.com');
    const headers = new Headers();
    headers.set('Authorization', `Basic ${btoa(`x-access-token:${this.env.GITHUB_READ_TOKEN}`)}`);
    headers.set('Content-Type', 'application/x-git-upload-pack-request');
    headers.set('Git-Protocol', 'version=2');
    return fetch(target, {
      method: request.method,
      headers,
      body: request.body,
      redirect: 'manual',
    });
  }
}

/**
 * Only the conversation's pinned model and web browsing are available; the API key stays outside
 * the container. OpenAI runs searches and reads pages, so the container never connects to other
 * sites.
 */
export class CourseAgentModelOutbound extends WorkerEntrypoint<
  Env,
  { model: string; sandboxId: string; conversationId: string; executionId: string }
> {
  override async fetch(request: Request) {
    const url = new URL(request.url);
    if (url.hostname !== 'model.internal' || url.search || request.method !== 'POST') {
      return new Response('Forbidden', { status: 403 });
    }
    if (url.pathname === '/v1/responses') return this.responses(request);
    if (url.pathname === '/v1/alpha/search') return this.search(request);
    return new Response('Forbidden', { status: 403 });
  }

  private get conversation() {
    return this.env.Conversation.getByName(this.ctx.props.conversationId);
  }

  private async responses(request: Request) {
    const body = (await request.json()) as {
      model?: string;
      input?: { role?: string }[];
      tools?: unknown;
      stream?: unknown;
      background?: unknown;
      service_tier?: unknown;
    };
    if (body.model !== this.ctx.props.model) return new Response('Forbidden', { status: 403 });
    const refusal = modelRequestRefusal(body);
    if (refusal) return new Response(refusal, { status: 403 });
    const compaction = codexRequestKind(body) === 'compaction';
    // Later requests in a turn end with tool output; only the role is read, never the content.
    // Local compaction ends with a user-role summarization prompt, so it is excluded by kind.
    const firstOfTurn = !compaction && body.input?.at(-1)?.role === 'user';
    const started = Date.now();
    if (firstOfTurn) logEvent('model_request_sent', { sandboxId: this.ctx.props.sandboxId });
    const response = await this.conversation.proxyModelRequest(
      JSON.stringify(body),
      this.ctx.props.executionId,
    );
    if (firstOfTurn || compaction) {
      logEvent(compaction ? 'model_compaction_started' : 'model_response_started', {
        sandboxId: this.ctx.props.sandboxId,
        status: response.status,
        elapsedMs: Date.now() - started,
      });
    }
    return response;
  }

  private async search(request: Request) {
    const body = (await request.json()) as Record<string, unknown>;
    if (body.model !== this.ctx.props.model) return new Response('Forbidden', { status: 403 });
    const prepared = prepareSearchRequest(body);
    if ('refusal' in prepared) {
      logEvent('web_search_refused', { sandboxId: this.ctx.props.sandboxId });
      return Response.json({ output: prepared.refusal });
    }
    const started = Date.now();
    const response = await this.conversation.proxySearchRequest(
      JSON.stringify(prepared.forward),
      prepared.operations,
      this.ctx.props.executionId,
    );
    logEvent('web_search', {
      sandboxId: this.ctx.props.sandboxId,
      operations: prepared.operations,
      status: response.status,
      elapsedMs: Date.now() - started,
    });
    return response;
  }
}

const MAX_PREVIEW_POST_BYTES = 5 * 1024 * 1024;

/** Routes preview.internal static assets without credentials and preview pages through Conversation. */
export class CourseAgentPreviewOutbound extends WorkerEntrypoint<
  Env,
  { sandboxId: string; conversationId: string; executionId: string; assetsPrefix?: string }
> {
  override async fetch(request: Request) {
    const url = new URL(request.url);
    if (url.hostname !== 'preview.internal' || !parsePreviewPath(url.pathname + url.search)) {
      return new Response('Forbidden', { status: 403 });
    }
    if (isPublicPreviewAssetPath(request.method, url.pathname, this.ctx.props.assetsPrefix)) {
      const target = buildPlTargetUrl(this.env.PL_SERVICE_URL, url.pathname, url.search);
      const response = await fetch(target, {
        method: request.method,
        redirect: 'manual',
      });
      return sanitizePreviewResponse(response, this.env.PL_SERVICE_URL);
    }
    if (request.method !== 'GET' && request.method !== 'HEAD' && request.method !== 'POST') {
      return new Response('Forbidden', { status: 403 });
    }
    let body: ArrayBuffer | null = null;
    if (request.method === 'POST') {
      body = await request.arrayBuffer();
      if (body.byteLength > MAX_PREVIEW_POST_BYTES) {
        return new Response('Payload Too Large', { status: 413 });
      }
    }
    const conversation = this.env.Conversation.getByName(this.ctx.props.conversationId);
    return conversation.proxyPreviewRequest(
      {
        method: request.method,
        pathAndSearch: url.pathname + url.search,
        contentType: request.headers.get('Content-Type'),
        body,
      },
      this.ctx.props.executionId,
    );
  }
}

/** Container, process and archive operations only; lifecycle policy lives in Conversation. */
export class CourseSandbox extends DurableObject<Env> {
  private process: ExecProcess | null = null;
  private nativeToken: string | null = null;
  // Set by prepare(): a container this instance just started has no orphaned processes, and the
  // first runner start must not kill a course clone that is running alongside it.
  private freshContainer = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(async () => {
      if (ctx.container?.running) {
        await ctx.container.setInactivityTimeout(MAX_CONTAINER_INACTIVITY_SECONDS * 1000);
      }
    });
  }

  private get container() {
    if (!this.ctx.container) throw new Error('Course sandbox container binding is missing');
    return this.ctx.container;
  }

  private get backups() {
    return new DirectoryBackup(this.container, workerExports.DirectoryBackupGateway, {
      binding: 'CHECKPOINTS',
      prefix: 'checkpoints/',
    });
  }

  // Kept apart from checkpoints, which belong to one conversation and are deleted with it.
  // A branch's snapshot is shared by every conversation on that branch.
  private get repositorySnapshots() {
    return new DirectoryBackup(this.container, workerExports.DirectoryBackupGateway, {
      binding: 'CHECKPOINTS',
      prefix: 'repository-snapshots/',
    });
  }

  private async exec(args: string[], user = 'root') {
    const result = await (await this.container.exec(args, { user })).output();
    if (result.exitCode !== 0) {
      throw new SandboxCommandError(
        `Sandbox command failed: ${new TextDecoder().decode(result.stderr)}`,
        result.exitCode,
      );
    }
    return result;
  }

  /**
   * Start an isolated workspace and configure Codex. A checkpoint is restored here; otherwise the
   * caller adds course files with `addCourseFiles()`, which can run while the Codex runner starts.
   */
  async prepare(
    config: CourseSource & { model: string },
    checkpoint: DirectoryBackupRecord | null,
  ) {
    if (this.container.running) throw new Error('Refusing to reinitialize a running sandbox');
    const instance = parseInstance(this.env.SANDBOX_INSTANCE_TYPE);
    // The default `lite` (256 MiB) is too small for Codex and course tooling, and running out of
    // memory restarts the instance, losing unsaved edits.
    this.container.start({
      image: this.container.images.courseAgent,
      enableInternet: false,
      instance,
    });
    await this.container.setInactivityTimeout(MAX_CONTAINER_INACTIVITY_SECONDS * 1000);
    if (config.type !== 'local') {
      await this.container.interceptOutboundHttp(
        'repository.internal:80',
        workerExports.CourseAgentGitHubOutbound({ props: { repository: config.repository } }),
      );
    }
    if (checkpoint) {
      await this.backups.restore(checkpoint);
      // The agent owns its home and may have deleted .codex.
      await this.exec(['mkdir', '-p', `${SESSION}/home/.codex`], AGENT_USER);
      // The image's Codex config may be newer than the checkpoint's, so it is reinstalled.
      await this.exec([
        'install',
        '-o',
        '1000',
        '-g',
        '1000',
        '-m',
        '0644',
        CODEX_CONFIG,
        `${SESSION}/home/.codex/config.toml`,
      ]);
      // The agent may also have deleted its course data directory.
      await this.exec(['mkdir', '-p', COURSE_DATA], AGENT_USER);
      // addCourseFiles() locks a fresh workspace once its files are in place.
      await this.lockSession();
    } else {
      const mounted = await this.exec(['sh', '-c', MOUNT_WORKSPACE_FILESYSTEM, 'sh', SESSION]);
      // The sandbox still works on the disk, only with a slower start.
      if (new TextDecoder().decode(mounted.stdout).trim() !== 'ext4') {
        reportError(
          new Error(`Workspace image unavailable: ${new TextDecoder().decode(mounted.stderr)}`),
        );
      }
      // Run as the agent so the workspace directories that -D creates belong to it.
      await this.exec(
        ['install', '-D', '-m', '0644', CODEX_CONFIG, `${SESSION}/home/.codex/config.toml`],
        AGENT_USER,
      );
      await this.exec(['mkdir', '-p', COURSE_DATA], AGENT_USER);
    }
    // Codex loads skills from /etc/codex/skills (its admin scope): read-only for the agent and
    // outside the checkpointed workspace, so each sandbox gets this Worker deploy's skills.
    await this.exec(['sh', '-c', 'rm -rf /etc/codex/skills && mkdir -p /etc/codex/skills']);
    await new Files(this.container).writeFile(
      '/etc/codex/skills.tar.gz',
      Buffer.from(SKILLS_TAR_GZ_BASE64, 'base64'),
    );
    await this.exec([
      'sh',
      '-c',
      'tar -xzf /etc/codex/skills.tar.gz -C /etc/codex/skills --no-same-owner && chmod -R a+rX,go-w /etc/codex/skills && rm -f /etc/codex/skills.tar.gz',
    ]);
    this.freshContainer = true;
    // Returned rather than only logged: this Durable Object's logs can arrive late or not at all
    // while its container keeps it busy, so the conversation logs startup instead.
    return { instance };
  }

  /** Keep the parent root-owned so the agent cannot rename or replace course/home directories. */
  private async lockSession() {
    await this.exec(['chown', 'root:root', SESSION]);
  }

  /**
   * Route the model through the conversation for this turn. Each turn gets a new execution ID, so
   * a request made after its turn ends is refused until the next turn starts.
   */
  async authorizeModel(config: { model: string; conversationId: string; executionId: string }) {
    await this.container.interceptOutboundHttp(
      'model.internal:80',
      workerExports.CourseAgentModelOutbound({
        props: { ...config, sandboxId: this.ctx.id.name },
      }),
    );
  }

  /** Route question previews through the conversation for this turn. */
  async authorizePreview(config: {
    conversationId: string;
    executionId: string;
    assetsPrefix?: string;
  }) {
    await this.container.interceptOutboundHttp(
      'preview.internal:80',
      workerExports.CourseAgentPreviewOutbound({
        props: { ...config, sandboxId: this.ctx.id.name },
      }),
    );
  }

  /** Whether `relativePath` in the course checkout differs from the synced baseline. */
  async hasUnsavedPathChanges(
    source: CourseSource,
    relativePath: string,
    syncedCommitHash?: string,
  ): Promise<boolean> {
    const course = `${SESSION}/course`;
    const git = async (...args: string[]) => {
      const result = await this.exec(
        ['git', '--literal-pathspecs', '-c', 'safe.directory=*', '-C', course, ...args],
        AGENT_USER,
      );
      return new TextDecoder().decode(result.stdout);
    };
    let baseCommit: string | null = null;
    if (source.type === 'local') {
      baseCommit = (await git('rev-parse', '--verify', `${LOCAL_SAVED_REF}^{commit}`)).trim();
    } else if (syncedCommitHash && /^[0-9a-f]{40}$/.test(syncedCommitHash)) {
      const hasCommit = await git(
        'rev-parse',
        '--verify',
        '--quiet',
        `${syncedCommitHash}^{commit}`,
      )
        .then(() => true)
        .catch(() => false);
      if (hasCommit) {
        baseCommit = syncedCommitHash;
      } else {
        const fetched = await git('fetch', '--depth', '1', 'origin', syncedCommitHash)
          .then(() => true)
          .catch(() => false);
        if (fetched) baseCommit = syncedCommitHash;
      }
    }
    baseCommit ??=
      source.type === 'local' ? LOCAL_SAVED_REF : await githubReviewBase(git, source.branch);
    const tracked = await git(
      'diff',
      '--relative',
      '--name-only',
      '-z',
      baseCommit,
      '--',
      relativePath,
    );
    if (tracked.split('\0').some(Boolean)) return true;
    const untracked = await git(
      'ls-files',
      '--others',
      '--exclude-standard',
      '-z',
      '--',
      relativePath,
    );
    return untracked.split('\0').some(Boolean);
  }

  /**
   * Unpack the local snapshot, or restore or clone the repository, into a freshly prepared
   * workspace. Without a course ID, which an older PrairieLearn does not send, the repository is
   * cloned and no snapshot is read or saved.
   */
  async addCourseFiles(config: CourseSource, courseId?: string): Promise<CourseFilesSource> {
    let loaded: CourseFilesSource;
    if (config.type === 'local') {
      const archive = await this.env.CHECKPOINTS.get(config.archiveKey);
      if (!archive) throw new Error('The local course snapshot is missing');
      const files = new Files(this.container);
      await files.writeFile('/tmp/course-source.tar.gz', archive.body);
      const repoDir = config.directory === '.' ? `${SESSION}/course` : `${SESSION}/repository`;
      await this.exec(['mkdir', '-p', repoDir], AGENT_USER);
      await this.exec(['tar', '-xzf', '/tmp/course-source.tar.gz', '-C', repoDir], AGENT_USER);
      await this.exec(['rm', '/tmp/course-source.tar.gz']);
      await this.exec(['git', 'init', '--initial-branch=local', repoDir], AGENT_USER);
      // Local Git must track exact bytes for both the baseline and later reviews.
      await files.writeFile(
        `${repoDir}/.git/info/attributes`,
        '* -text -filter -ident -working-tree-encoding\n',
      );
      await this.exec(['git', '-C', repoDir, 'add', '--all'], AGENT_USER);
      await this.exec(
        [
          'git',
          '-C',
          repoDir,
          '-c',
          'commit.gpgsign=false',
          'commit',
          '--allow-empty',
          '-m',
          'Initial local course snapshot',
        ],
        AGENT_USER,
      );
      await this.exec(['git', '-C', repoDir, 'update-ref', LOCAL_SAVED_REF, 'HEAD'], AGENT_USER);
      if (config.directory !== '.') {
        // Preserve the original Git paths while keeping the native runner's course path stable.
        await this.exec(
          ['ln', '-s', `repository/${config.directory}`, `${SESSION}/course`],
          AGENT_USER,
        );
      }
      loaded = { source: 'local' };
    } else {
      const lookup = courseId
        ? await this.findRepositorySnapshot(repositorySnapshotKey(courseId, config))
        : null;
      const saved = lookup?.saved;
      const restored =
        saved && Date.now() - saved.uploaded.getTime() < SNAPSHOT_MAX_AGE_MS
          ? await this.restoreRepository(config, saved.backup)
          : null;
      loaded = restored ?? (await this.cloneRepository(config, lookup));
    }
    await this.lockSession();
    return loaded;
  }

  private async cloneRepository(
    source: { repository: string; branch: string },
    snapshotLookup: RepositorySnapshotLookup | null,
  ): Promise<CourseFilesSource> {
    const started = Date.now();
    // Reviews only need the branch tip, and later fetches still work from a shallow clone.
    // Full history made large course repositories take most of startup to clone.
    // The agent's instructions say the clone is shallow and how to deepen it when a request
    // needs history; keep them in step with this.
    await this.exec(
      [
        'git',
        ...PARALLEL_CHECKOUT,
        'clone',
        '--depth',
        '1',
        '--single-branch',
        '--branch',
        source.branch,
        '--',
        `http://repository.internal/${source.repository}.git`,
        `${SESSION}/course`,
      ],
      AGENT_USER,
    );
    const cloneMs = Date.now() - started;
    const snapshotMs = snapshotLookup ? await this.saveRepositorySnapshot(snapshotLookup) : null;
    return { source: 'clone', cloneMs, snapshotMs };
  }

  /**
   * Archive the Git directory of the clone just made, for the course's later sandboxes on this
   * branch to restore. This must run before the agent does: only then does the directory hold nothing but
   * what GitHub served. The working tree is left out because it is several times larger and a
   * sandbox checks it out locally in seconds. Returns how long saving took, or null if it failed.
   */
  private async saveRepositorySnapshot({ key, saved }: RepositorySnapshotLookup) {
    const started = Date.now();
    try {
      const snapshot = await this.repositorySnapshots.backup({
        dir: `${SESSION}/course/.git`,
        name: key,
        signal: AbortSignal.timeout(SNAPSHOT_TRANSFER_TIMEOUT_MS),
      });
      // The record is written only if it is still the one this sandbox found before cloning.
      // When several sandboxes clone to replace the same record, the first one's snapshot stays:
      // replacing it too would fail the restores already reading it.
      const published = await this.env.CHECKPOINTS.put(key, JSON.stringify(snapshot), {
        onlyIf: saved ? { etagMatches: saved.etag } : new Headers({ 'If-None-Match': '*' }),
      });
      if (!published) {
        await this.repositorySnapshots.delete(snapshot);
      } else if (saved) {
        // A sandbox restoring the replaced archive fails that restore, clones, and then finds
        // this record already replaced, so it keeps this snapshot.
        await this.repositorySnapshots.delete(saved.backup);
      }
      return Date.now() - started;
    } catch (error) {
      // The clone is already in place, so the conversation can start without a snapshot.
      reportError(error);
      return null;
    }
  }

  /**
   * Read the snapshot record that the key names. Returns null if it cannot be read, so the
   * sandbox clones without replacing a record it could not see.
   */
  private async findRepositorySnapshot(key: string): Promise<RepositorySnapshotLookup | null> {
    try {
      const record = await this.env.CHECKPOINTS.get(key);
      return {
        key,
        saved: record && {
          etag: record.etag,
          uploaded: record.uploaded,
          backup: await record.json<DirectoryBackupRecord>(),
        },
      };
    } catch (error) {
      reportError(error);
      return null;
    }
  }

  /**
   * Restore a snapshot, then fetch and check out the branch tip, which downloads only what changed
   * since the snapshot was saved. The result matches a fresh clone except that objects the branch
   * no longer uses stay in the object store, and the reflog still names the snapshot's commit.
   * Returns null when the caller should clone instead.
   */
  private async restoreRepository(
    source: { repository: string; branch: string },
    snapshot: DirectoryBackupRecord,
  ): Promise<CourseFilesSource | null> {
    const course = `${SESSION}/course`;
    const { branch } = source;
    try {
      const started = Date.now();
      await this.exec(['mkdir', course], AGENT_USER);
      await this.repositorySnapshots.restore(snapshot, {
        dir: `${course}/.git`,
        signal: AbortSignal.timeout(SNAPSHOT_TRANSFER_TIMEOUT_MS),
      });
      const restored = Date.now();
      // An explicit refspec keeps a branch name that starts with `-` from being read as an option.
      await this.exec(
        [
          'git',
          '-C',
          course,
          'fetch',
          '--depth',
          '1',
          'origin',
          `+refs/heads/${branch}:refs/remotes/origin/${branch}`,
        ],
        AGENT_USER,
      );
      const fetched = Date.now();
      await this.exec(
        [
          'git',
          ...PARALLEL_CHECKOUT,
          '-C',
          course,
          'reset',
          '--hard',
          `refs/remotes/origin/${branch}`,
        ],
        AGENT_USER,
      );
      return {
        source: 'snapshot',
        restoreMs: restored - started,
        fetchMs: fetched - restored,
        checkoutMs: Date.now() - fetched,
      };
    } catch (error) {
      // A snapshot only saves time, so one that cannot be restored or fetched must not fail
      // startup. Cloning still works without it, and a slow clone replaces it.
      reportError(error);
      await this.exec(['rm', '-rf', course]);
      return null;
    }
  }

  /**
   * Copy uploaded attachments into the sandbox as root-owned files the agent can read but not
   * change. Uploads that have since expired are skipped; a new message's were checked on arrival.
   */
  async writeAttachments(conversationId: string, attachments: Attachment[]) {
    const paths = attachments.map(attachmentPath);
    await this.exec(['mkdir', '-p', ...paths.map((path) => path.slice(0, path.lastIndexOf('/')))]);
    // A restored sandbox copies every earlier attachment, so the copies run concurrently.
    const files = new Files(this.container);
    await Promise.all(
      attachments.map(async (attachment, index) => {
        const upload = await this.env.CHECKPOINTS.get(uploadKey(conversationId, attachment.id));
        if (upload) await files.writeFile(paths[index], upload.body);
      }),
    );
    await this.exec(['chmod', '-R', 'a+rX,go-w', UPLOADS_DIR]);
  }

  /**
   * Capture changed-file contents; Conversation persists the returned snapshot. Changes outside
   * the review limits are returned rather than thrown, because error classes don't survive RPC
   * and only those should go back to the agent unreported.
   */
  async captureReview(source: CourseSource): Promise<ReviewSnapshot | { unsupported: string }> {
    try {
      return await this.snapshotChanges(source);
    } catch (error) {
      if (error instanceof UnsupportedReviewError) return { unsupported: error.message };
      throw error;
    }
  }

  private async snapshotChanges(source: CourseSource) {
    const course = `${SESSION}/course`;
    const files = new Files(this.container);
    const options = { cwd: course, user: AGENT_UID_GID };
    const git = async (...args: string[]) => {
      const result = await this.exec(
        ['git', '--literal-pathspecs', '-c', 'safe.directory=*', '-C', course, ...args],
        AGENT_USER,
      );
      try {
        // ignoreBOM keeps a leading U+FEFF, which is part of a file name, not a byte-order mark.
        return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(result.stdout);
      } catch {
        throw new UnsupportedReviewError('Changed file names must be valid UTF-8.');
      }
    };
    if (source.type === 'github') await git('check-ref-format', `refs/heads/${source.branch}`);
    const baseCommit =
      source.type === 'local'
        ? (await git('rev-parse', '--verify', `${LOCAL_SAVED_REF}^{commit}`)).trim()
        : await githubReviewBase(git, source.branch);
    // Include local commits, working files, and untracked files.
    const tracked = await git(
      'diff',
      '--relative',
      '--name-only',
      '-z',
      '--no-renames',
      baseCommit,
      '--',
    );
    const untracked = await git('ls-files', '--others', '--exclude-standard', '-z');
    const paths = [...new Set((tracked + untracked).split('\0').filter(Boolean))];
    const additions: ReviewSnapshot['additions'] = [];
    const deletions: ReviewSnapshot['deletions'] = [];
    let total = 0;
    for (const path of paths) {
      const entry = await git('ls-tree', '-l', baseCommit, '--', path);
      let original: string | null = null;
      if (entry) {
        if (!entry.startsWith('100644 blob ')) {
          throw new UnsupportedReviewError(`Unsupported course file: ${path}`);
        }
        if (Number(entry.split('\t')[0].trim().split(/\s+/)[3]) > MAX_REVIEW_FILE_BYTES) {
          throw new UnsupportedReviewError(`Review file is too large: ${path}`);
        }
        const blob = await this.exec(
          ['git', '-C', course, 'cat-file', 'blob', `${baseCommit}:./${path}`],
          AGENT_USER,
        );
        original = Buffer.from(blob.stdout).toString('base64');
      }
      let info;
      try {
        info = await files.lstat(path, options);
      } catch (error) {
        if (!SandboxFileError.is(error) || error.code !== 'ENOENT') throw error;
      }
      let contents: string | null = null;
      if (info) {
        if (info.type !== 'file' || (info.mode & 0o100) !== 0) {
          throw new UnsupportedReviewError(
            `Only non-executable regular files are supported: ${path}`,
          );
        }
        // Checking first avoids reading a huge file; the bytes read are checked again below.
        if (info.size > BigInt(MAX_REVIEW_FILE_BYTES)) {
          throw new UnsupportedReviewError(`Review file is too large: ${path}`);
        }
        // Capture bytes now: later edits must not change what the instructor approves.
        const bytes = Buffer.from(await (await files.readFile(path, options)).arrayBuffer());
        // The agent's tools can still be writing, so the file may have grown since lstat.
        if (bytes.length > MAX_REVIEW_FILE_BYTES) {
          throw new UnsupportedReviewError(`Review file is too large: ${path}`);
        }
        contents = bytes.toString('base64');
      }
      if (contents === original) continue;
      if (contents === null) deletions.push({ path });
      else additions.push({ path, contents });
      // Count originals, including deletions: PL must be able to display the diff.
      total += (original?.length ?? 0) + (contents?.length ?? 0);
      if (total > MAX_REVIEW_BYTES) {
        throw new UnsupportedReviewError('Reviewed changes are too large');
      }
      if (additions.length + deletions.length > 100) {
        throw new UnsupportedReviewError('A review may change at most 100 files');
      }
    }
    // The other limits are checked above; what remains is the agent's choice of file names.
    const snapshot = ReviewSnapshotSchema.safeParse(
      source.type === 'github'
        ? {
            type: 'github',
            repository: source.repository,
            branch: source.branch,
            baseCommit,
            additions,
            deletions,
          }
        : { type: 'local', additions, deletions },
    );
    if (!snapshot.success) {
      throw new UnsupportedReviewError(
        'Changed file paths must use forward slashes and must not contain .git or control characters.',
      );
    }
    return snapshot.data;
  }

  /**
   * Record the approved bytes on the baseline ref without touching the agent's checkout.
   * Stage the captured contents, not the working tree, which may have changed since capture.
   */
  async advanceLocalBaseline(files: { path: string; contents: string | null }[]) {
    const scratch = '/tmp/course-agent-saved';
    const git = async (...args: string[]) => {
      const result = await this.exec(
        ['env', `GIT_INDEX_FILE=${scratch}/index`, 'git', '-C', `${SESSION}/course`, ...args],
        AGENT_USER,
      );
      return new TextDecoder().decode(result.stdout).trim();
    };
    await this.exec(['mkdir', '-p', scratch], AGENT_USER);
    try {
      // update-index paths are relative to the repository root, which contains the course.
      const prefix = await git('rev-parse', '--show-prefix');
      const toplevel = await git('rev-parse', '--show-toplevel');
      const storage = new Files(this.container);
      await git('read-tree', LOCAL_SAVED_REF);
      for (const [index, file] of files.entries()) {
        const fullPath = `${prefix}${file.path}`;
        if (file.contents === null) {
          await git('-C', toplevel, 'update-index', '--force-remove', '--', fullPath);
          continue;
        }
        const blobPath = `${scratch}/${index}`;
        // The agent can create files in the scratch directory, so write as the agent's user.
        await storage.writeFile(blobPath, Buffer.from(file.contents, 'base64'), {
          user: AGENT_UID_GID,
        });
        const sha = await git('hash-object', '-w', '--no-filters', '--', blobPath);
        await git(
          '-C',
          toplevel,
          'update-index',
          '--add',
          '--cacheinfo',
          `100644,${sha},${fullPath}`,
        );
      }
      const tree = await git('write-tree');
      const commit = await git(
        '-c',
        'commit.gpgsign=false',
        'commit-tree',
        tree,
        '-p',
        LOCAL_SAVED_REF,
        '-m',
        'Saved by PrairieLearn',
      );
      await git('update-ref', LOCAL_SAVED_REF, commit);
    } finally {
      await this.exec(['rm', '-rf', scratch]);
    }
  }

  /** Only private DO callers can upgrade to the runner; no Worker route exposes this port. */
  override async fetch(request: Request): Promise<Response> {
    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
      return new Response('WebSocket required', { status: 426 });
    }
    if (!this.container.running) throw new Error('Native runner has no live sandbox');
    // A fresh connection follows sandbox startup or Conversation DO recovery. Replace any
    // orphaned runner before reconnecting; ordinary turns reuse the existing connection.
    if (this.freshContainer) this.freshContainer = false;
    else await this.stopProcesses();
    this.nativeToken = crypto.randomUUID();
    const digest = await crypto.subtle.digest(
      'SHA-256',
      new TextEncoder().encode(this.nativeToken),
    );
    const hash = Array.from(new Uint8Array(digest), (byte) =>
      byte.toString(16).padStart(2, '0'),
    ).join('');
    // Codex tells the model the date and zone of the system clock, and commands the agent runs
    // print times in it. A missing zone, or one the image does not know, sets the clock to UTC,
    // replacing an earlier runner's zone. The clock only affects how times read, so a failure to
    // set it is reported rather than failing the turn.
    try {
      await this.exec([
        'sh',
        '-c',
        'zone=$1; test -f "/usr/share/zoneinfo/$zone" || zone=Etc/UTC; ln -sfn "/usr/share/zoneinfo/$zone" /etc/localtime && echo "$zone" > /etc/timezone',
        'sh',
        request.headers.get('X-Course-Timezone') ?? 'Etc/UTC',
      ]);
    } catch (error) {
      reportError(error, { step: 'set_timezone' });
    }
    const started = Date.now();
    this.process = await this.container.exec(
      [
        'codex-app-server',
        '--listen',
        `ws://0.0.0.0:${NATIVE_PORT}`,
        '--ws-auth',
        'capability-token',
        '--ws-token-sha256',
        hash,
      ],
      {
        user: AGENT_USER,
        // Threads set their own cwd to the course. Home exists before course files are added, so
        // the runner can start while the repository is still being cloned.
        cwd: `${SESSION}/home`,
        env: { HOME: `${SESSION}/home`, CODEX_HOME: `${SESSION}/home/.codex` },
        stdout: 'ignore',
        stderr: 'ignore',
      },
    );
    logEvent('runner_started', {
      sandboxId: this.ctx.id.name,
      pid: this.process.pid,
      elapsedMs: Date.now() - started,
    });
    let exitCode: number | null = null;
    void this.process.exitCode.then((code) => {
      exitCode = code;
    });
    const port = this.container.getTcpPort(NATIVE_PORT);
    const forwarded = new Request('http://container/', request);
    forwarded.headers.delete('host');
    forwarded.headers.set('Authorization', `Bearer ${this.nativeToken}`);
    const deadline = started + 30_000;
    let failures = 0;
    // Use the upgrade for readiness: an empty health response can break the next pooled request.
    // https://github.com/cloudflare/workerd/issues/7597
    // Only connection establishment is retried; protocol commands have not been sent yet.
    for (;;) {
      try {
        const response = await port.fetch(forwarded);
        const elapsedMs = Date.now() - started;
        logEvent('runner_ready', { sandboxId: this.ctx.id.name, elapsedMs, failures });
        return response;
      } catch (error) {
        failures++;
        if (exitCode === null && Date.now() < deadline) {
          await scheduler.wait(100);
          continue;
        }
        const facts = JSON.stringify({
          elapsedMs: Date.now() - started,
          failures,
          exitCode,
          containerRunning: this.container.running,
        });
        throw new Error(`Codex runner did not listen: ${facts}`, { cause: error });
      }
    }
  }

  /**
   * A stopped container has lost its files: crashes, host maintenance, and restarts
   * do not preserve it, so only the last checkpoint remains.
   */
  isRunning() {
    return this.container.running;
  }

  /** Stop all agent/tool processes and verify none can keep editing files. */
  async stopProcesses() {
    if (!this.container.running) {
      this.process = null;
      this.nativeToken = null;
      return;
    }
    // A terminal Codex event does not prove detached tools stopped. Kill and verify
    // every process of the dedicated uid for explicit Stop, recovery, or backup.
    await this.exec(['sh', '-c', STOP_AGENT_PROCESSES]);
    if (this.process) {
      await this.process.exitCode;
      this.process = null;
    }
    this.nativeToken = null;
  }

  /** Create a new archive without changing the conversation's committed backup. */
  async checkpoint() {
    await this.stopProcesses();
    return this.backups.backup({
      dir: SESSION,
      exclude: [
        'home/.cache',
        'home/.agent-browser',
        'home/.config/chromium',
        '**/node_modules',
        'home/.codex/auth.json',
      ],
    });
  }

  /** Saves downloaded course data outside the course checkout; returns the file path. */
  async writeCourseData(dataset: string, contents: ReadableStream<Uint8Array>) {
    const path = `${COURSE_DATA}/${dataset}-${crypto.randomUUID().slice(0, 8)}.jsonl`;
    await new Files(this.container).writeFile(path, contents, { user: AGENT_UID_GID });
    return path;
  }

  async deleteCheckpoint(checkpoint: DirectoryBackupRecord) {
    await this.backups.delete(checkpoint);
  }

  async destroy() {
    await this.container.destroy();
    this.process = null;
    this.nativeToken = null;
  }
}
