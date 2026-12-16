import { WorkerEntrypoint } from 'cloudflare:workers';

import {
  PREVIEW_ORIGIN,
  buildPlTargetUrl,
  isPublicPreviewAssetPath,
  parsePreviewPath,
  sanitizePreviewResponse,
} from './preview-requests.js';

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
    const conversation = this.env.Conversation.getByName(this.ctx.props.conversationId);
    // The incoming request can carry a non-serializable AbortSignal. Forward only
    // the body and its encoding, never browser credentials or the request signal.
    const contentType = request.headers.get('Content-Type');
    return conversation.proxyPreviewRequest(
      new Request(request, {
        signal: null,
        headers: contentType ? { 'Content-Type': contentType } : {},
      }),
      this.ctx.props.executionId,
    );
  }
}
