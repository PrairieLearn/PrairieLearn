import { WorkerEntrypoint } from 'cloudflare:workers';

import {
  PREVIEW_ORIGIN,
  isPublicPath,
  prairieLearnUrl,
  sanitizePreviewResponse,
} from './preview-requests.js';

/**
 * Answers every request the preview browser makes. Public files come straight from PrairieLearn;
 * the rest goes to Conversation, which checks that the preview is open and adds credentials.
 */
export class CourseAgentPreviewOutbound extends WorkerEntrypoint<
  Env,
  { conversationId: string; previewId: string }
> {
  override async fetch(request: Request) {
    const url = new URL(request.url);
    if (url.origin !== PREVIEW_ORIGIN) return new Response('Forbidden', { status: 403 });
    if (isPublicPath(request.method, url.pathname)) {
      const response = await fetch(prairieLearnUrl(this.env.PL_SERVICE_URL, url), {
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
      this.ctx.props.previewId,
    );
  }
}
