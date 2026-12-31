import assert from 'node:assert/strict';
import { openAsBlob } from 'node:fs';
import { type FileHandle, cp, mkdir, open, realpath, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { execa } from 'execa';
import * as tar from 'tar';
import { dir as temporaryDirectory } from 'tmp-promise';
import { z } from 'zod';

import {
  type ApprovalMode,
  MAX_REVIEW_LIST_BYTES,
  type PageCatalog,
  type ReviewDecision,
  type ReviewSnapshot,
  ReviewSnapshotSchema,
  ServiceReviewSchema,
} from '@prairielearn/course-agent-types';
import * as error from '@prairielearn/error';

import { config } from '../../../lib/config.js';
import { getActiveKey } from '../../../lib/key-ring.js';

export function buildCourseAgentServiceRequest(path: string) {
  const { courseAgentServiceUrl, courseAgentServiceToken } = config;
  if (!courseAgentServiceUrl || !courseAgentServiceToken) {
    throw new error.HttpStatusError(503, 'Scout is not configured');
  }
  return {
    url: new URL(
      path,
      courseAgentServiceUrl.endsWith('/') ? courseAgentServiceUrl : `${courseAgentServiceUrl}/`,
    ),
    headers: { Authorization: `Bearer ${getActiveKey(courseAgentServiceToken)}` },
  };
}

const CreatedConversationSchema = z.object({ id: z.uuid() });

/** Creates a conversation in Cloudflare and returns its service-generated ID; no agent turn runs yet. */
export async function createCourseAgentConversation(binding: {
  repository: string;
  branch: string;
  pages: PageCatalog;
  approvalMode: ApprovalMode;
}): Promise<string> {
  return createConversation('conversations', JSON.stringify(binding), 'application/json');
}

/** Snapshot current course files and their Git history without exposing host paths. */
export async function createLocalCourseAgentConversation(
  coursePath: string,
  pages: PageCatalog,
  approvalMode: ApprovalMode,
): Promise<string> {
  assert(config.devMode, 'Local course agent initialization is only available in development');
  const temporary = await temporaryDirectory({ unsafeCleanup: true });
  try {
    const sourcePath = await realpath(coursePath);
    const repository = path.join(temporary.path, 'repository');
    const archive = path.join(temporary.path, 'source.tar.gz');
    await mkdir(repository);
    const history = await execa(
      'git',
      ['rev-parse', '--show-prefix', '--symbolic-full-name', '--verify', 'HEAD'],
      { cwd: sourcePath, reject: false },
    );
    let directory = '.';
    if (history.exitCode === 0) {
      const [prefix, ref] = history.stdout.split('\n');
      directory = prefix || '.';
      await execa('git', ['init', '--initial-branch=local'], { cwd: repository });
      // Keep the directory prefix so Git can filter the history without a second rewrite.
      await execa('git', ['fast-export', `--refspec=${ref}:refs/heads/local`, 'HEAD', '--', '.'], {
        cwd: sourcePath,
        buffer: false,
      }).pipe('git', ['fast-import', '--quiet'], { cwd: repository });
      await execa('git', ['reset', '--mixed'], { cwd: repository });
    }
    await cp(sourcePath, path.join(repository, directory), {
      recursive: true,
      verbatimSymlinks: true,
      filter: (entry) =>
        !path
          .relative(sourcePath, entry)
          .split(path.sep)
          .some((part) => ['.git', 'node_modules', '.venv', '__pycache__'].includes(part)),
    });
    await tar.create(
      {
        file: archive,
        cwd: repository,
        gzip: true,
      },
      ['.'],
    );
    // A file-backed Blob streams the upload with a known Content-Length for R2.
    const body = await openAsBlob(archive);
    return await createConversation('conversations/local', body, 'application/gzip', {
      'X-PL-Course-Directory': encodeURIComponent(directory),
      // The body is the archive, so the catalog travels in a header.
      'X-PL-Pages': encodeURIComponent(JSON.stringify(pages)),
      'X-PL-Approval-Mode': approvalMode,
    });
  } finally {
    await temporary.cleanup();
  }
}

async function createConversation(
  path: string,
  body: BodyInit,
  contentType: string,
  extraHeaders: Record<string, string> = {},
) {
  const { url, headers } = buildCourseAgentServiceRequest(path);
  const response = await fetch(url, {
    method: 'POST',
    headers: { ...headers, ...extraHeaders, 'Content-Type': contentType },
    body,
    signal: AbortSignal.timeout(60_000),
  });
  if (!response.ok) {
    throw new error.HttpStatusError(502, 'Could not start a conversation.');
  }
  return CreatedConversationSchema.parse(await response.json()).id;
}

/** Wait for sandbox recovery; lifecycle updates keep connected browsers informed. */
export async function resumeCourseAgentConversation(agentConversationId: string) {
  const { url, headers } = buildCourseAgentServiceRequest(
    `conversations/${encodeURIComponent(agentConversationId)}/resume`,
  );
  const response = await fetch(url, {
    method: 'POST',
    headers,
  });
  if (!response.ok) {
    throw new error.HttpStatusError(
      response.status === 409 ? 409 : 503,
      response.status === 409
        ? 'Conversation is not blocked or is already recovering.'
        : 'Could not resume the conversation.',
    );
  }
  return z.object({ recovered: z.literal(true) }).parse(await response.json());
}

/** The caller must have checked that the instructor owns the conversation. */
export async function setCourseAgentApprovalMode(
  agentConversationId: string,
  approvalMode: ApprovalMode,
) {
  const { url, headers } = buildCourseAgentServiceRequest(
    `conversations/${encodeURIComponent(agentConversationId)}/approval-mode`,
  );
  const response = await fetch(url, {
    method: 'PUT',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ approvalMode }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) {
    throw new error.HttpStatusError(502, 'Could not change the approval mode.');
  }
}

/** The service's record of a review, file changes or an action request, or null if it has none. */
export async function getCourseAgentReview(agentConversationId: string, reviewId: string) {
  const { url, headers } = buildCourseAgentServiceRequest(
    `conversations/${encodeURIComponent(agentConversationId)}/reviews/${encodeURIComponent(reviewId)}`,
  );
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new error.HttpStatusError(502, 'Could not load the review');
  return ServiceReviewSchema.nullable().parse(await response.json());
}

// Larger chunks pile up in memory faster than Node frees them.
const READ_CHUNK_BYTES = 64 * 1024;

async function readBytes(file: FileHandle, position: number, length: number) {
  const { buffer, bytesRead } = await file.read({ buffer: Buffer.alloc(length), position });
  if (bytesRead !== length) throw new Error('Could not read the downloaded changes.');
  return buffer;
}

export interface DownloadedReview {
  snapshot: ReviewSnapshot;
  /** Reads the proposed contents of one of the snapshot's additions, in chunks. */
  readAddition: (path: string) => AsyncIterable<Buffer>;
  /** Deletes the downloaded contents. */
  close: () => Promise<void>;
}

/**
 * Downloads the files a review would change to a temporary file, so that callers can read them one
 * at a time instead of holding the whole review in memory. The caller must close it.
 */
export async function downloadCourseAgentReview(
  agentConversationId: string,
  reviewId: string,
): Promise<DownloadedReview> {
  const { url, headers } = buildCourseAgentServiceRequest(
    `conversations/${encodeURIComponent(agentConversationId)}/reviews/${encodeURIComponent(reviewId)}/snapshot`,
  );
  // Covers the whole download. Less than the 60 s the service waits for PrairieLearn to start
  // saving the changes.
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(45_000) });
  if (!response.ok || !response.body) {
    throw new error.HttpStatusError(502, 'Could not load the changes');
  }
  const temporaryPath = path.join(
    config.courseAgentTemporaryDirectory ?? tmpdir(),
    `course-agent-review-${crypto.randomUUID()}`,
  );
  const file = await open(temporaryPath, 'wx+', 0o600);
  try {
    // The open file stays usable, and its space is freed when it closes, even if the process dies.
    await unlink(temporaryPath);
    await file.writeFile(response.body);
    const { size: downloadedBytes } = await file.stat();
    const start = await readBytes(file, 0, Math.min(downloadedBytes, MAX_REVIEW_LIST_BYTES));
    let offset = start.indexOf('\n') + 1;
    const snapshot = ReviewSnapshotSchema.parse(JSON.parse(start.toString('utf8', 0, offset)));
    const locations = new Map<string, { offset: number; size: number }>();
    for (const { path, size } of snapshot.additions) {
      locations.set(path, { offset, size });
      offset += size;
    }
    if (offset !== downloadedBytes) throw new Error('The downloaded changes are incomplete.');
    return {
      snapshot,
      async *readAddition(path) {
        const { offset, size } = locations.get(path)!;
        for (let read = 0; read < size; read += READ_CHUNK_BYTES) {
          yield await readBytes(file, offset + read, Math.min(READ_CHUNK_BYTES, size - read));
        }
      },
      close: () => file.close(),
    };
  } catch (error) {
    await file.close();
    throw error;
  }
}

/**
 * Relays the instructor's decision on a review; the caller must have checked that they own the
 * conversation. The service runs an approved action, or starts saving approved changes, before it
 * answers.
 */
export async function decideCourseAgentReview(
  agentConversationId: string,
  reviewId: string,
  decision: ReviewDecision,
) {
  const { url, headers } = buildCourseAgentServiceRequest(
    `conversations/${encodeURIComponent(agentConversationId)}/reviews/${encodeURIComponent(reviewId)}/decision`,
  );
  const response = await fetch(url, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify(decision),
    // The service waits up to 60s for PrairieLearn to run an action; wait longer here so we get
    // its answer rather than timing out first.
    signal: AbortSignal.timeout(90_000),
  });
  if (response.status === 404) {
    throw new error.HttpStatusError(409, 'This request is no longer pending.');
  }
  if (response.status === 409) throw new error.HttpStatusError(409, await response.text());
  if (!response.ok) throw new error.HttpStatusError(502, 'Could not record the decision.');
  return z.object({ decision: z.enum(['approved', 'denied']) }).parse(await response.json());
}
