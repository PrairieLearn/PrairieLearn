import { WorkerEntrypoint } from 'cloudflare:workers';

import {
  PREVIEW_ORIGIN,
  buildPlTargetUrl,
  isPublicPreviewAssetPath,
  parsePreviewPath,
  sanitizePreviewResponse,
} from './preview-requests.js';

const MAX_PREVIEW_POST_BYTES = 5 * 1024 * 1024;

/** Routes preview.internal static assets without credentials and preview pages through Conversation. */
export class CourseAgentPreviewOutbound extends WorkerEntrypoint<
  Env,
  { conversationId: string; executionId: string; assetsPrefix?: string }
> {
  override async fetch(request: Request) {
    const url = new URL(request.url);
    if (url.origin !== PREVIEW_ORIGIN || !parsePreviewPath(url.pathname + url.search)) {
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
