export const PREVIEW_ORIGIN = 'http://preview.internal';

/** PrairieLearn's own limit for a submitted form, which can hold uploaded files. */
const MAX_BODY_BYTES = 5 * 1536 * 1024;

/**
 * The PrairieLearn URL for a request to `preview.internal`. Setting the path on a fixed origin
 * matters: `new URL('//other.example/x', plUrl)` would leave PrairieLearn.
 */
export function prairieLearnUrl(plUrl: string, url: URL) {
  const target = new URL(plUrl);
  target.pathname = url.pathname;
  target.search = url.search;
  return target;
}

/**
 * Whether to fetch a path from PrairieLearn without credentials. Scripts, styles, and fonts are
 * public and live outside `/pl/`, wherever `assetsPrefix` puts them, or under `/pl/static/`.
 */
export function isPublicPath(method: string, pathname: string) {
  if (method !== 'GET' && method !== 'HEAD') return false;
  // Express ignores case when it matches routes.
  const path = pathname.toLowerCase();
  if (path.startsWith('/socket.io/')) return false;
  return !/^\/pl(\/|$)/.test(path) || path.startsWith('/pl/static/');
}

/** Whether a request may reach PrairieLearn with the service's credentials. */
export function isAllowedCoursePreviewPath(courseId: string, method: string, pathname: string) {
  const prefix = `/pl/course/${courseId}/course_agent/tools/preview/`;
  if (method === 'GET' || method === 'HEAD') return pathname.startsWith(prefix);
  // Only question previews accept answers. Student submissions are read-only.
  return method === 'POST' && pathname.startsWith(`${prefix}question/`);
}

/** Reads a request's body. Returns null, without reading the rest, once it is over the limit. */
export async function readPreviewBody(request: Request) {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of request.body ?? []) {
    size += chunk.byteLength;
    if (size > MAX_BODY_BYTES) return null;
    chunks.push(chunk);
  }
  return new Blob(chunks);
}

/** Strip upstream cookies and rewrite same-origin redirects onto `http://preview.internal`. */
export function sanitizePreviewResponse(response: Response, plUrl: string): Response {
  const headers = new Headers(response.headers);
  headers.delete('Set-Cookie');
  const location = headers.get('Location');
  if (location) {
    const target = new URL(location, plUrl);
    if (target.origin === new URL(plUrl).origin) {
      headers.set('Location', `${PREVIEW_ORIGIN}${target.pathname}${target.search}${target.hash}`);
    }
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
