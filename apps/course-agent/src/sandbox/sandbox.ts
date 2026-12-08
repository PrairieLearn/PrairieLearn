import { DirectoryBackup, type DirectoryBackupRecord, Files } from '@cloudflare/sandbox';
// `this.ctx.exports` is a Sentry proxy, and Container methods reject proxied Fetchers, so the
// loopback bindings handed to the container come from the module's own `exports`.
// https://github.com/getsentry/sentry-javascript/issues/27091
import { DurableObject, WorkerEntrypoint, exports as workerExports } from 'cloudflare:workers';
import { z } from 'zod';

import {
  MAX_REVIEW_BYTES,
  MAX_REVIEW_FILES,
  MAX_REVIEW_FILE_BYTES,
  MAX_REVIEW_PATH_BYTES,
  type ReviewSnapshot,
  ReviewSnapshotSchema,
} from '@prairielearn/course-agent-types';

import {
  type Attachment,
  UPLOADS_DIR,
  attachmentPath,
  uploadKey,
} from '../conversation/attachments.js';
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

// Captures a review as a Git bundle in one container command. Prints a single JSON header line
// (`{"baseCommit":"...","commit":"..."}\n`) followed by the raw Git bundle bytes on stdout, or
// nothing when there are no changes. For GitHub reviews the bundle is incremental against `base`;
// for local reviews it is a self-contained two-commit orphan bundle (empty placeholders -> proposed
// files) so PrairieLearn can read it without sharing the sandbox's Git history. Exit status 3 means
// the change is unsupported, with the reason on stderr.
const CAPTURE_REVIEW = `
import hashlib, json, os, stat, subprocess, sys, uuid

course, base, mode = sys.argv[1], sys.argv[2], sys.argv[3]
max_file_bytes, max_files, max_bytes, max_path_bytes = map(int, sys.argv[4:8])
os.chdir(course)

def git(*args, input=None):
    result = subprocess.run(
        ['git', '--literal-pathspecs', '-c', 'safe.directory=*', *args],
        input=input, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
    )
    if result.returncode != 0:
        sys.stderr.buffer.write(result.stderr)
        sys.exit(1)
    return result.stdout

def unsupported(message):
    sys.stderr.write(message)
    sys.exit(3)

def valid_path(path):
    return (
        1 <= len(path.encode('utf-16-le')) // 2 <= 1024
        and not path.startswith('/')
        and '\\\\' not in path
        and all(ord(ch) >= 32 for ch in path)
        and all(part not in ('', '.', '..') and part.lower() != '.git' for part in path.split('/'))
    )

def quote_fast_import_path(path):
    return '"' + path.replace('"', '\\\\"') + '"'

def names(output):
    try:
        # A leading U+FEFF is part of a file name, not a byte-order mark.
        return [name.decode('utf-8') for name in output.split(b'\\0') if name]
    except UnicodeDecodeError:
        unsupported('Changed file names must be valid UTF-8.')

# Include local commits, working files, and untracked files. Reviews don't change modes.
tracked = names(git('-c', 'core.fileMode=false', 'diff', '--relative', '--name-only', '-z', '--no-renames', base, '--'))
untracked = names(git('ls-files', '--others', '--exclude-standard', '-z'))
paths = list(dict.fromkeys(tracked + untracked))

tree = {}
if paths:
    for entry in git('ls-tree', '-r', '-z', '-l', base, '--', '.').split(b'\\0'):
        if not entry:
            continue
        metadata, _, name = entry.partition(b'\\t')
        file_mode, _, oid, size = metadata.split()
        # Submodules (160000 commit) print '-' for size; they are rejected if touched below.
        tree[name.decode('utf-8', 'surrogateescape')] = (file_mode, oid, int(size) if size != b'-' else 0)

additions = []
deletions = []
total = 0
path_bytes = 0
for path in paths:
    original = tree.get(path)
    # PL keeps an existing file's mode, so executable files can be edited and deleted.
    if original and original[0] not in (b'100644', b'100755'):
        unsupported(f'{path} is a symlink or submodule in the course repository, which reviews do not support.')
    try:
        info = os.lstat(path)
    except (FileNotFoundError, NotADirectoryError):
        info = None
    # A directory that replaced a file deletes it; the directory's files are listed too.
    if info and stat.S_ISDIR(info.st_mode):
        info = None
    data = None
    if info:
        if not stat.S_ISREG(info.st_mode):
            unsupported(f'{path} is not a regular file; reviews support only regular files.')
        with open(path, 'rb') as file:
            # Read up to one byte past the limit: the agent's tools may still be writing.
            data = file.read(max_file_bytes + 1)
            if len(data) > max_file_bytes:
                # A committed mode-only change on a >1 MiB file still shows up in git diff; skip if unchanged.
                if original and info.st_size == original[2]:
                    hasher = hashlib.sha1(b'blob %d\\0' % info.st_size)
                    hasher.update(data)
                    read = len(data)
                    while chunk := file.read(65536):
                        read += len(chunk)
                        hasher.update(chunk)
                    if read == info.st_size and hasher.hexdigest().encode() == original[1]:
                        continue
                unsupported(f'Review file is too large: {path}')
        blob = hashlib.sha1(b'blob %d\\0' % len(data) + data).hexdigest().encode()
        if original and original[1] == blob:
            continue
        # PL reads a modified file's original to display its diff. Deleted files can be any size.
        if original and original[2] > max_file_bytes:
            unsupported(f'Review file is too large: {path}')
    elif not original:
        continue
    if not valid_path(path):
        unsupported('Changed file paths must use forward slashes and must not contain .git or control characters.')
    # Deletions are not counted: PL shows deleted contents only when they fit its display budget.
    if data is not None:
        total += len(data) + (original[2] if original else 0)
    if total > max_bytes:
        unsupported('Reviewed changes are too large')
    path_bytes += len(path.encode())
    if path_bytes > max_path_bytes:
        unsupported(f'The changed file paths total more than {max_path_bytes} bytes; change fewer files in one review.')
    if len(additions) + len(deletions) >= max_files:
        unsupported(f'A review may change at most {max_files} files')
    if data is not None:
        file_mode = original[0].decode('ascii') if original else '100644'
        additions.append((path, file_mode, data))
    else:
        deletions.append(path)

if not additions and not deletions:
    sys.exit(0)

tmp_ref = f'refs/prairielearn/tmp-review-{uuid.uuid4().hex}'
try:
    parts = []
    if mode == 'github':
        parts.append(f'commit {tmp_ref}\\ncommitter PrairieLearn <course-agent@prairielearn.com> 0 +0000\\ndata 0\\nfrom {base}\\n'.encode('utf-8'))
        # Deletions go first, so a file can replace a directory or the reverse.
        for path in deletions:
            parts.append(f'D {quote_fast_import_path(path)}\\n'.encode('utf-8'))
        for path, file_mode, data in additions:
            parts.append(f'M {file_mode} inline {quote_fast_import_path(path)}\\ndata {len(data)}\\n'.encode('utf-8'))
            parts.append(data)
            parts.append(b'\\n')
    else:
        # Local reviews don't share Git history with PL's host checkout, so pack a self-contained
        # two-commit orphan chain: empty placeholders for deletions -> proposed files.
        parts.append(f'commit {tmp_ref}\\nmark :1\\ncommitter PrairieLearn <course-agent@prairielearn.com> 0 +0000\\ndata 0\\n'.encode('utf-8'))
        for path in deletions:
            parts.append(f'M 100644 inline {quote_fast_import_path(path)}\\ndata 0\\n'.encode('utf-8'))
        parts.append(f'commit {tmp_ref}\\nmark :2\\ncommitter PrairieLearn <course-agent@prairielearn.com> 0 +0000\\ndata 0\\nfrom :1\\ndeleteall\\n'.encode('utf-8'))
        for path, file_mode, data in additions:
            parts.append(f'M {file_mode} inline {quote_fast_import_path(path)}\\ndata {len(data)}\\n'.encode('utf-8'))
            parts.append(data)
            parts.append(b'\\n')
    parts.append(b'done\\n')
    git('fast-import', '--quiet', '--done', input=b''.join(parts))
    commit_sha = git('rev-parse', tmp_ref).decode('ascii').strip()
    if mode == 'github':
        bundle_base = base
        bundle = git('bundle', 'create', '-', f'^{base}', tmp_ref)
    else:
        bundle_base = git('rev-parse', f'{tmp_ref}^').decode('ascii').strip()
        bundle = git('bundle', 'create', '-', tmp_ref)
finally:
    subprocess.run(
        ['git', '-c', 'safe.directory=*', 'update-ref', '-d', tmp_ref],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )

header = json.dumps({'baseCommit': bundle_base, 'commit': commit_sha}, separators=(',', ':')).encode('ascii')
sys.stdout.buffer.write(header + b'\\n' + bundle)
`;

/**
 * Records approved contents from a local review bundle on the baseline ref in one container
 * command, without touching the agent's checkout or index.
 */
const ADVANCE_LOCAL_BASELINE = `
import os, subprocess, sys

course, scratch, ref, base_stub, proposed = sys.argv[1:6]
env = {**os.environ, 'GIT_INDEX_FILE': os.path.join(scratch, 'index')}

def git(*args, input=None):
    result = subprocess.run(
        ['git', '-c', 'safe.directory=*', '-C', course, *args],
        input=input, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env,
    )
    if result.returncode != 0:
        sys.stderr.buffer.write(result.stderr)
        sys.exit(1)
    return result.stdout

git('bundle', 'unbundle', os.path.join(scratch, 'review.bundle'))
# Index paths are relative to the repository root, which contains the course.
prefix = git('rev-parse', '--show-prefix').decode().rstrip('\\n')
toplevel = git('rev-parse', '--show-toplevel').decode().rstrip('\\n')
raw = git('diff-tree', '-r', '--no-renames', '-z', base_stub, proposed).split(b'\\0')
deletions = []
additions = []
i = 0
while i + 1 < len(raw):
    meta = raw[i].decode('ascii')
    file_path = raw[i + 1].decode('utf-8')
    i += 2
    if not meta.startswith(':'):
        continue
    _, new_mode, _, new_sha, status = meta[1:].split()
    if status == 'D':
        deletions.append(file_path)
    else:
        additions.append((new_mode, new_sha, file_path))

git('read-tree', ref)
# Deletions go first, so a file can replace a directory or the reverse.
lines = [f"0 {'0' * 40}\\t{prefix + file_path}" for file_path in deletions]
for new_mode, new_sha, file_path in additions:
    lines.append(f'{new_mode} {new_sha}\\t{prefix + file_path}')
if lines:
    git('-C', toplevel, 'update-index', '-z', '--index-info', input=('\\0'.join(lines) + '\\0').encode('utf-8'))
tree = git('write-tree').decode().strip()
commit = git('-c', 'commit.gpgsign=false', 'commit-tree', tree, '-p', ref, '-m', 'Saved by PrairieLearn')
git('update-ref', ref, commit.decode().strip())
`;

/** Changes the agent can fix itself, as opposed to sandbox faults that need reporting. */
class UnsupportedReviewError extends Error {}

/** A container command that exited unsuccessfully, keeping its exit code for callers to inspect. */
class SandboxCommandError extends Error {
  constructor(
    readonly stderr: string,
    readonly exitCode: number,
  ) {
    super(`Sandbox command failed: ${stderr}`);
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
      throw new SandboxCommandError(new TextDecoder().decode(result.stderr), result.exitCode);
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
      await this.exec(['mkdir', '-p', `${SESSION}/repository`], AGENT_USER);
      await this.exec(
        ['tar', '-xzf', '/tmp/course-source.tar.gz', '-C', `${SESSION}/repository`],
        AGENT_USER,
      );
      await this.exec(['rm', '/tmp/course-source.tar.gz']);
      await this.exec(
        ['git', 'init', '--initial-branch=local', `${SESSION}/repository`],
        AGENT_USER,
      );
      // Local Git must track exact bytes for both the baseline and later reviews.
      await files.writeFile(
        `${SESSION}/repository/.git/info/attributes`,
        '* -text -filter -ident -working-tree-encoding\n',
      );
      await this.exec(['git', '-C', `${SESSION}/repository`, 'add', '--all'], AGENT_USER);
      await this.exec(
        [
          'git',
          '-C',
          `${SESSION}/repository`,
          '-c',
          'commit.gpgsign=false',
          'commit',
          '--allow-empty',
          '-m',
          'Initial local course snapshot',
        ],
        AGENT_USER,
      );
      await this.exec(
        ['git', '-C', `${SESSION}/repository`, 'update-ref', LOCAL_SAVED_REF, 'HEAD'],
        AGENT_USER,
      );
      // Preserve the original Git paths while keeping the native runner's course path stable.
      await this.exec(
        ['ln', '-s', `repository/${config.directory}`, `${SESSION}/course`],
        AGENT_USER,
      );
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
   * Capture changed-file contents as a Git bundle written directly to R2 at `reviewKey`, returning
   * only the tiny commit metadata over DO RPC. Changes outside the review limits are returned
   * rather than thrown, because error classes don't survive RPC and only those should go back to
   * the agent unreported.
   */
  async captureReview(
    source: CourseSource,
    reviewKey: string,
  ): Promise<
    | { status: 'saved'; snapshot: ReviewSnapshot }
    | { status: 'empty' }
    | { status: 'unsupported'; message: string }
  > {
    try {
      return await this.snapshotChanges(source, reviewKey);
    } catch (error) {
      if (error instanceof UnsupportedReviewError) {
        return { status: 'unsupported', message: error.message };
      }
      throw error;
    }
  }

  private async snapshotChanges(source: CourseSource, reviewKey: string) {
    const course = `${SESSION}/course`;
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
    let output;
    try {
      output = await this.exec(
        [
          // -I keeps the agent's working directory and site-packages off the module path.
          'python3',
          '-I',
          '-c',
          CAPTURE_REVIEW,
          course,
          baseCommit,
          source.type,
          String(MAX_REVIEW_FILE_BYTES),
          String(MAX_REVIEW_FILES),
          String(MAX_REVIEW_BYTES),
          String(MAX_REVIEW_PATH_BYTES),
        ],
        AGENT_USER,
      );
    } catch (error) {
      if (error instanceof SandboxCommandError && error.exitCode === 3) {
        throw new UnsupportedReviewError(error.stderr);
      }
      throw error;
    }
    if (output.stdout.byteLength === 0) return { status: 'empty' as const };
    const bytes = new Uint8Array(output.stdout);
    const newline = bytes.indexOf(0x0a);
    if (newline === -1) throw new Error('Malformed review bundle header');
    const header = JSON.parse(new TextDecoder().decode(bytes.subarray(0, newline))) as {
      baseCommit: string;
      commit: string;
    };
    const snapshot = ReviewSnapshotSchema.parse(
      source.type === 'github'
        ? {
            type: 'github',
            repository: source.repository,
            branch: source.branch,
            baseCommit: header.baseCommit,
            commit: header.commit,
          }
        : { type: 'local', baseCommit: header.baseCommit, commit: header.commit },
    );
    await this.env.CHECKPOINTS.put(reviewKey, bytes.subarray(newline + 1), {
      httpMetadata: { contentType: 'application/octet-stream' },
    });
    return { status: 'saved' as const, snapshot };
  }

  /**
   * Record the approved bytes from a local review bundle on the baseline ref without touching the
   * agent's checkout.
   */
  async advanceLocalBaseline(reviewKey: string, baseStub: string, proposedCommit: string) {
    const object = await this.env.CHECKPOINTS.get(reviewKey);
    if (!object) throw new Error(`Missing review bundle at ${reviewKey}`);
    const scratch = `/tmp/course-agent-saved-${crypto.randomUUID()}`;
    const storage = new Files(this.container);
    await this.exec(['mkdir', '-p', scratch], AGENT_USER);
    try {
      // The agent can create files in the scratch directory, so write as the agent's user.
      await storage.writeFile(`${scratch}/review.bundle`, object.body, {
        user: AGENT_UID_GID,
      });
      await this.exec(
        [
          'python3',
          '-I',
          '-c',
          ADVANCE_LOCAL_BASELINE,
          `${SESSION}/course`,
          scratch,
          LOCAL_SAVED_REF,
          baseStub,
          proposedCommit,
        ],
        AGENT_USER,
      );
    } finally {
      await this.exec(['rm', '-rf', scratch]).catch(() => {});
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
      exclude: ['home/.cache', '**/node_modules', 'home/.codex/auth.json'],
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
