export const PREVIEW_ORIGIN = 'http://preview.internal';

const PUBLIC_STATIC_PREFIXES = [
  '/assets/',
  '/pl/static/',
  '/stylesheets/',
  '/javascripts/',
  '/localscripts/',
  '/images/',
  '/node_modules/',
];

const PUBLIC_STATIC_EXACT = new Set(['/favicon.ico', '/favicon-dev.ico']);

/** Parse a path+query targeting `preview.internal`, rejecting scheme-relative `//` or backslashes. */
export function parsePreviewPath(pathAndSearch: string): URL | null {
  if (
    !pathAndSearch.startsWith('/') ||
    pathAndSearch.startsWith('//') ||
    pathAndSearch.includes('\\')
  ) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(pathAndSearch, PREVIEW_ORIGIN);
  } catch {
    return null;
  }
  if (
    parsed.origin !== PREVIEW_ORIGIN ||
    !parsed.pathname.startsWith('/') ||
    parsed.pathname.startsWith('//') ||
    parsed.pathname.includes('\\')
  ) {
    return null;
  }
  return parsed;
}

/** Build a target URL on `plUrl`'s origin while preserving any configured base path prefix. */
export function buildPlTargetUrl(plUrl: string, pathname: string, search = ''): URL {
  if (!pathname.startsWith('/') || pathname.startsWith('//') || pathname.includes('\\')) {
    throw new Error('Invalid preview pathname');
  }
  const base = new URL(plUrl);
  const basePath = base.pathname.replace(/\/+$/, '');
  const target = new URL(base.origin);
  target.pathname = `${basePath}${pathname}`;
  target.search = search;
  if (target.origin !== base.origin) {
    throw new Error('Preview target origin mismatch');
  }
  return target;
}

function validCustomAssetRoot(assetsPrefix: string | undefined): string | null {
  if (!assetsPrefix) return null;
  const trimmed = assetsPrefix.trim().replace(/\/+$/, '');
  if (
    trimmed.length <= 1 ||
    !trimmed.startsWith('/') ||
    trimmed.startsWith('//') ||
    trimmed.includes('\\')
  ) {
    return null;
  }
  if (trimmed.startsWith('/pl') && trimmed !== '/pl/static' && !trimmed.startsWith('/pl/static/')) {
    return null;
  }
  return `${trimmed}/`;
}

/** Whether `pathname` is a credential-free PrairieLearn static asset needed to render a preview. */
export function isPublicPreviewAssetPath(
  method: string,
  pathname: string,
  assetsPrefix = '/assets',
) {
  if (method !== 'GET' && method !== 'HEAD') return false;
  if (!pathname.startsWith('/') || pathname.startsWith('//') || pathname.includes('\\')) {
    return false;
  }
  if (PUBLIC_STATIC_EXACT.has(pathname)) return true;
  const customRoot = validCustomAssetRoot(assetsPrefix);
  if (customRoot && pathname.startsWith(customRoot)) return true;
  return PUBLIC_STATIC_PREFIXES.some((prefix) => pathname.startsWith(prefix));
}

/** Whether `method` and `pathname` target an allowed question-preview route in `courseId`. */
export function isAllowedCoursePreviewPath(courseId: string, method: string, pathname: string) {
  if (!pathname.startsWith('/') || pathname.startsWith('//') || pathname.includes('\\')) {
    return false;
  }
  const prefix = `/pl/course/${courseId}/course_agent/tools/`;
  if (!pathname.startsWith(prefix)) return false;
  const relative = pathname.slice(prefix.length);

  if (/^question\/\d+\/preview\/?$/.test(relative)) {
    return method === 'GET' || method === 'POST';
  }
  if (method !== 'GET' && method !== 'HEAD') return false;

  return (
    /^question\/\d+\/preview\/variant\/\d+\/submission\/\d+$/.test(relative) ||
    /^question\/\d+\/(?:clientFilesCourse|clientFilesQuestion|generatedFilesQuestion|file|preview\/file|text|preview\/text)\/.+$/.test(
      relative,
    ) ||
    /^question\/\d+\/submission\/\d+\/file\/.+$/.test(relative) ||
    /^clientFilesCourse\/.+$/.test(relative) ||
    /^(?:sharedElements\/course\/\d+\/)?(?:cacheableElements\/[^/]+|elements)\/.+$/.test(
      relative,
    ) ||
    /^(?:cacheableElementExtensions\/[^/]+|elementExtensions)\/.+$/.test(relative)
  );
}

/** Strip upstream cookies and rewrite same-origin redirects onto `http://preview.internal`. */
export function sanitizePreviewResponse(response: Response, plUrl: string): Response {
  const location = response.headers.get('Location');
  const hasCookie = response.headers.has('Set-Cookie') || response.headers.has('Set-Cookie2');
  if (!location && !hasCookie) return response;

  const headers = new Headers(response.headers);
  headers.delete('Set-Cookie');
  headers.delete('Set-Cookie2');

  if (location) {
    try {
      const resolved = new URL(location, plUrl);
      if (resolved.origin === new URL(plUrl).origin) {
        headers.set(
          'Location',
          `${PREVIEW_ORIGIN}${resolved.pathname}${resolved.search}${resolved.hash}`,
        );
      }
    } catch {
      // Leave malformed Location untouched.
    }
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
