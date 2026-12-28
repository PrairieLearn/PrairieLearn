import assert from 'node:assert/strict';
import { openAsBlob } from 'node:fs';
import { cp, mkdir, realpath } from 'node:fs/promises';
import * as path from 'node:path';

import { execa } from 'execa';
import * as tar from 'tar';
import { dir as temporaryDirectory } from 'tmp-promise';
import { z } from 'zod';

import {
  type ApprovalMode,
  type PageCatalog,
  type ReviewDecision,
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

/**
 * The files a review would change and the proposed contents of its additions by path, or null once
 * the agent service no longer has them.
 */
export async function getCourseAgentReviewSnapshot(agentConversationId: string, reviewId: string) {
  const { url, headers } = buildCourseAgentServiceRequest(
    `conversations/${encodeURIComponent(agentConversationId)}/reviews/${encodeURIComponent(reviewId)}/snapshot`,
  );
  // Less than the 60 s the service waits for PrairieLearn to start saving the changes.
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(45_000) });
  if (response.status === 404) return null;
  if (!response.ok) throw new error.HttpStatusError(502, 'Could not load the changes');
  const body = Buffer.from(await response.arrayBuffer());
  let offset = body.indexOf('\n') + 1;
  const snapshot = ReviewSnapshotSchema.parse(JSON.parse(body.toString('utf8', 0, offset)));
  const contents = new Map<string, Buffer>();
  for (const { path: file, size } of snapshot.additions) {
    contents.set(file, body.subarray(offset, offset + size));
    offset += size;
  }
  if (offset !== body.length) throw new Error('The downloaded changes are incomplete.');
  return { snapshot, contents };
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
