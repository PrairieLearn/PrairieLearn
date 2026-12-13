import {
  QuestionPreviewResponseSchema,
  normalizeQuestionQid,
} from '@prairielearn/course-agent-types';

import type { ToolReply } from '../sandbox/codex.js';
import type { CourseSandbox, CourseSource } from '../sandbox/sandbox.js';

import { type PrairieLearnContext, authHeaders, errorMessage } from './prairielearn.js';

export { normalizeQuestionQid };

const REQUEST_TIMEOUT_MS = 30_000;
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

export async function previewQuestion({
  context,
  sandbox,
  source,
  question,
  previewAvailable = true,
  onAssetsPrefix,
}: {
  context: PrairieLearnContext;
  sandbox: DurableObjectStub<CourseSandbox>;
  source: CourseSource;
  question: string;
  previewAvailable?: boolean;
  onAssetsPrefix?: (assetsPrefix: string) => Promise<void>;
}): Promise<ToolReply> {
  if (!context.courseId) {
    return {
      success: false,
      text: 'Question previews are unavailable. Reload the PrairieLearn page.',
    };
  }
  if (!previewAvailable) {
    return {
      success: false,
      text: 'Question previews are unavailable in this sandbox session. Start a new conversation to preview questions in the browser.',
    };
  }
  const qid = normalizeQuestionQid(question);
  if (!qid) {
    return { success: false, text: 'Provide a question directory path under questions/.' };
  }

  const target = buildPlTargetUrl(
    context.plUrl,
    `/pl/course/${context.courseId}/course_agent/tools/preview_question`,
  );
  const response = await fetch(target, {
    method: 'POST',
    headers: { ...authHeaders(context), 'Content-Type': 'application/json' },
    body: JSON.stringify({ question: qid }),
    redirect: 'manual',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  if (response.status >= 300 && response.status < 400) {
    return {
      success: false,
      text: 'Question previews are not available on this PrairieLearn server yet.',
    };
  }

  if (!response.ok) {
    const message = (await errorMessage(response)) || `HTTP ${response.status}`;
    if (response.status === 404 && !message.includes('no synced question')) {
      return {
        success: false,
        text: 'Question previews are not available on this PrairieLearn server yet.',
      };
    }
    if (response.status === 404) {
      const unsaved = await sandbox
        .hasUnsavedPathChanges(source, `questions/${qid}`)
        .catch(() => false);
      if (unsaved) {
        return {
          success: false,
          text: `PrairieLearn does not have a synced question named "${qid}" yet, and questions/${qid} has unsaved changes in your checkout. Save and sync the changes with request_changes first, then preview it.`,
        };
      }
    }
    return { success: false, text: message };
  }

  const preview = QuestionPreviewResponseSchema.parse(await response.json());
  if (preview.assetsPrefix && preview.assetsPrefix !== '/assets') {
    await onAssetsPrefix?.(preview.assetsPrefix);
  }

  const unsavedChanges = await sandbox
    .hasUnsavedPathChanges(source, `questions/${preview.qid}`, preview.commitHash ?? undefined)
    .catch(() => false);

  const lines = [
    `Preview URL: ${PREVIEW_ORIGIN}${preview.previewPath}`,
    `Question: ${preview.qid}${preview.title ? ` (${preview.title})` : ''}`,
    unsavedChanges
      ? `Checkout status: questions/${preview.qid} has unsaved edits in your checkout. This preview renders the version currently synced in PrairieLearn; save and sync with request_changes first to preview new edits.`
      : 'Checkout status: Synced with your checkout.',
  ];
  if (preview.syncErrors) {
    lines.push(`Sync errors:\n${preview.syncErrors}`);
  }
  if (preview.syncWarnings) {
    lines.push(`Sync warnings:\n${preview.syncWarnings}`);
  }
  if (preview.diagnostics.length > 0) {
    lines.push(
      'HTML lint diagnostics:',
      ...preview.diagnostics.map(
        (d) => `  line ${d.line}:${d.column} [${d.severity}] ${d.message}`,
      ),
    );
  }
  lines.push(
    'Open this URL with `agent-browser open "<url>"` to inspect the rendered page, test answers with Save & Grade, try New variant, check `agent-browser errors` / `agent-browser console`, or capture a screenshot with `agent-browser screenshot` and inspect the PNG.',
  );

  return { success: true, text: lines.join('\n') };
}
