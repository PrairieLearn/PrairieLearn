import { getAgentByName } from 'agents';
import { Hono } from 'hono';

import {
  ApprovalModeSchema,
  CreateConversationInput,
  MAX_ATTACHMENT_BYTES,
  MAX_THUMBNAIL_BYTES,
  PageCatalogSchema,
  ReviewDecisionInput,
  SetApprovalModeInput,
  UUID_PATTERN,
} from '@prairielearn/course-agent-types';

import { imageType, thumbnailKey, uploadKey } from '../conversation/attachments.js';
import { reportError } from '../monitoring.js';

import { isAuthorized } from './auth.js';

// Set only while rotating PL_SERVICE_TOKEN, so it isn't a required secret in wrangler.jsonc.
const app = new Hono<{ Bindings: Env & { PL_SERVICE_TOKEN_PREVIOUS?: string } }>();

// PL's catalog is the existence/ownership authority for every conversation route.
// Only its authenticated server may create conversations or forward SDK traffic here.
app.use('*', async (c, next) => {
  const header = c.req.header('Authorization') ?? null;
  if (
    !isAuthorized(header, c.env.PL_SERVICE_TOKEN) &&
    !isAuthorized(header, c.env.PL_SERVICE_TOKEN_PREVIOUS)
  ) {
    return c.text('Unauthorized', 401);
  }
  await next();
});

/** The local route's body is the course archive, so its page catalog arrives in a header. */
function parsePagesHeader(header: string | undefined) {
  if (header === undefined) return { success: true as const, data: undefined };
  try {
    return PageCatalogSchema.safeParse(JSON.parse(decodeURIComponent(header)));
  } catch {
    return { success: false as const };
  }
}

// Local PL development uploads the authorized course's current files and Git history.
// The first message unpacks this archive; creation alone does not start a container.
app.post('/conversations/local', async (c) => {
  if (c.req.header('Content-Type') !== 'application/gzip' || !c.req.raw.body) {
    return c.text('Expected a gzip course archive', 400);
  }
  let rawDirectory: string;
  try {
    rawDirectory = decodeURIComponent(c.req.header('X-PL-Course-Directory') ?? '.');
  } catch {
    return c.text('Expected a relative course directory', 400);
  }
  if (rawDirectory.startsWith('/') || rawDirectory.includes('\0')) {
    return c.text('Expected a relative course directory', 400);
  }
  const directoryParts = rawDirectory.split('/').filter((part) => part !== '' && part !== '.');
  if (directoryParts.includes('..')) {
    return c.text('Expected a relative course directory', 400);
  }
  const directory = directoryParts.join('/') || '.';
  const pages = parsePagesHeader(c.req.header('X-PL-Pages'));
  if (!pages.success) return c.text('Invalid page catalog', 400);
  const approvalMode = ApprovalModeSchema.optional().safeParse(c.req.header('X-PL-Approval-Mode'));
  if (!approvalMode.success) return c.text('Invalid approval mode', 400);
  const id = crypto.randomUUID();
  const archiveKey = `local-sources/${id}.tar.gz`;
  await c.env.CHECKPOINTS.put(archiveKey, c.req.raw.body);
  try {
    const conversation = await getAgentByName(c.env.Conversation, id);
    await conversation.initialize(
      { type: 'local', archiveKey, directory },
      pages.data,
      approvalMode.data,
    );
  } catch (error) {
    await c.env.CHECKPOINTS.delete(archiveKey);
    throw error;
  }
  return c.json({ id }, 201);
});

app.post('/conversations', async (c) => {
  const input = CreateConversationInput.safeParse(await c.req.json().catch(() => null));
  if (!input.success) return c.text('Invalid request', 400);
  const id = crypto.randomUUID();
  const conversation = await getAgentByName(c.env.Conversation, id);
  const { pages, approvalMode, ...source } = input.data;
  await conversation.initialize({ type: 'github', ...source }, pages, approvalMode);
  return c.json({ id }, 201);
});

const conversations = new Hono<{ Bindings: Env }>();
conversations.use('/:id/*', async (c, next) => {
  if (!UUID_PATTERN.test(c.req.param('id')!)) return c.notFound();
  await next();
});
conversations.use('/:id/uploads/:uploadId/*', async (c, next) => {
  if (!UUID_PATTERN.test(c.req.param('uploadId')!)) return c.notFound();
  await next();
});

/** A request body's declared size, if it is 1 to `max` bytes. R2 requires a known length. */
function bodySize(request: Request, max: number) {
  const size = Number(request.headers.get('Content-Length'));
  return request.body && Number.isSafeInteger(size) && size >= 1 && size <= max ? size : null;
}

conversations.post('/:id/resume', async (c) => {
  const conversation = await getAgentByName(c.env.Conversation, c.req.param('id'));
  try {
    if (!(await conversation.resume())) {
      return c.json({ error: 'Conversation is not blocked or is already recovering' }, 409);
    }
    return c.json({ recovered: true });
  } catch (error) {
    // This handled RPC failure would otherwise be returned as a successful HTTP handler.
    reportError(error);
    return c.json({ error: 'Could not recover the course agent' }, 503);
  }
});

// The browser uploads each attachment before sending the message that refers to it by ID.
conversations.post('/:id/uploads', async (c) => {
  const size = bodySize(c.req.raw, MAX_ATTACHMENT_BYTES);
  if (size === null) return c.text(`Expected a file of 1 to ${MAX_ATTACHMENT_BYTES} bytes`, 400);
  // The conversation's Durable Object reserves room, so concurrent uploads can't overshoot the cap.
  const conversation = await getAgentByName(c.env.Conversation, c.req.param('id'));
  if (!(await conversation.reserveUpload(size))) {
    return c.text('This conversation has reached its attachment limit', 413);
  }
  const id = crypto.randomUUID();
  try {
    await c.env.CHECKPOINTS.put(uploadKey(c.req.param('id'), id), c.req.raw.body);
  } catch (error) {
    await conversation.releaseUpload(size);
    throw error;
  }
  return c.json({ id }, 201);
});

conversations.get('/:id/uploads/:uploadId', async (c) => {
  const upload = await c.env.CHECKPOINTS.get(uploadKey(c.req.param('id'), c.req.param('uploadId')));
  if (!upload) return c.notFound();
  return new Response(upload.body, {
    headers: {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(upload.size),
    },
  });
});

// The browser makes an image's preview, since Workers can't resize images without a paid service.
// Only an existing upload gets one, so thumbnails can't fill the bucket past the upload cap.
conversations.post('/:id/uploads/:uploadId/thumbnail', async (c) => {
  if (bodySize(c.req.raw, MAX_THUMBNAIL_BYTES) === null) {
    return c.text(`Expected a thumbnail of 1 to ${MAX_THUMBNAIL_BYTES} bytes`, 400);
  }
  const { id, uploadId } = c.req.param();
  if (!(await c.env.CHECKPOINTS.head(uploadKey(id, uploadId)))) return c.notFound();
  const bytes = new Uint8Array(await c.req.arrayBuffer());
  const contentType = imageType(bytes);
  if (!contentType) return c.text('Expected a PNG, JPEG, GIF, or WebP thumbnail', 415);
  await c.env.CHECKPOINTS.put(thumbnailKey(id, uploadId), bytes, { httpMetadata: { contentType } });
  return c.body(null, 204);
});

conversations.get('/:id/uploads/:uploadId/thumbnail', async (c) => {
  const thumbnail = await c.env.CHECKPOINTS.get(
    thumbnailKey(c.req.param('id'), c.req.param('uploadId')),
  );
  if (!thumbnail) return c.notFound();
  return new Response(thumbnail.body, {
    headers: {
      'Content-Type': thumbnail.httpMetadata!.contentType!,
    },
  });
});

conversations.put('/:id/approval-mode', async (c) => {
  const input = SetApprovalModeInput.safeParse(await c.req.json().catch(() => null));
  if (!input.success) return c.text('Invalid approval mode', 400);
  const conversation = await getAgentByName(c.env.Conversation, c.req.param('id'));
  await conversation.setApprovalMode(input.data.approvalMode);
  return c.json({ approvalMode: input.data.approvalMode });
});

conversations.get('/:id/reviews/:reviewId', async (c) => {
  const conversation = await getAgentByName(c.env.Conversation, c.req.param('id'));
  const found = await conversation.getReview(c.req.param('reviewId'), {
    forSave: c.req.query('snapshot') === 'running',
  });
  if (!found) return c.json(null);
  if (found.review.kind === 'action') return c.json(found.review);
  const object = found.snapshotKey ? await c.env.CHECKPOINTS.get(found.snapshotKey) : null;
  if (!object) return c.json({ ...found.review, snapshot: null });
  // Stream the R2 snapshot directly inside the JSON envelope without buffering it in Worker memory.
  const encoder = new TextEncoder();
  const prefix = encoder.encode(`${JSON.stringify(found.review).slice(0, -1)},"snapshot":`);
  const suffix = encoder.encode('}');
  const reader = object.body.getReader();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(prefix);
    },
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) {
        controller.enqueue(suffix);
        controller.close();
      } else {
        controller.enqueue(value);
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
  return new Response(stream, { headers: { 'Content-Type': 'application/json' } });
});

// PrairieLearn relays the instructor's decision once it has checked they own the conversation.
conversations.post('/:id/reviews/:reviewId/decision', async (c) => {
  const input = ReviewDecisionInput.safeParse(await c.req.json().catch(() => null));
  if (!input.success) return c.text('Invalid decision', 400);
  const conversation = await getAgentByName(c.env.Conversation, c.req.param('id'));
  const decided = await conversation.decideReview(c.req.param('reviewId'), input.data);
  if (!decided) return c.text('No such review', 404);
  if ('conflict' in decided) return c.text(decided.conflict, 409);
  return c.json(decided);
});

conversations.on('GET', ['/:id', '/:id/get-messages'], async (c) => {
  const conversation = await getAgentByName(c.env.Conversation, c.req.param('id'));
  return conversation.fetch(c.req.raw);
});

app.route('/conversations', conversations);
app.notFound((c) => c.text('Not found', 404));
app.onError((error, c) => {
  reportError(error);
  return c.json({ error: 'The course agent service failed' }, 500);
});

export default app;
