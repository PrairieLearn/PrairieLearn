import { QuestionPreviewResponseSchema } from '@prairielearn/course-agent-types';

import type { ToolReply } from '../sandbox/codex.js';
import type { CourseSandbox, CourseSource } from '../sandbox/sandbox.js';

import { type PrairieLearnContext, authHeaders, errorMessage } from './prairielearn.js';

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

export function normalizeQuestionQid(raw: string): string {
  const stripped = raw.trim().replace(/^\/+|\/+$/g, '');
  return stripped.startsWith('questions/') ? stripped.slice('questions/'.length) : stripped;
}

/** Whether `pathname` is a credential-free PrairieLearn static asset needed to render a preview. */
export function isPublicPreviewAssetPath(
  method: string,
  pathname: string,
  assetsPrefix = '/assets',
) {
  if (method !== 'GET' && method !== 'HEAD') return false;
  if (PUBLIC_STATIC_EXACT.has(pathname)) return true;
  const customRoot = `${assetsPrefix.replace(/\/$/, '')}/`;
  if (pathname.startsWith(customRoot)) return true;
  return PUBLIC_STATIC_PREFIXES.some((prefix) => pathname.startsWith(prefix));
}

/** Whether `method` and `pathname` target an allowed question-preview route in `courseId`. */
export function isAllowedCoursePreviewPath(courseId: string, method: string, pathname: string) {
  const prefix = `/pl/course/${courseId}/course_agent/tools/`;
  if (!pathname.startsWith(prefix)) return false;
  const relative = pathname.slice(prefix.length);

  if (/^question\/\d+\/preview\/?$/.test(relative)) {
    return method === 'GET' || method === 'POST';
  }
  if (method !== 'GET' && method !== 'HEAD') return false;

  return (
    /^question\/\d+\/preview\/variant\/\d+\/submission\/\d+$/.test(relative) ||
    /^question\/\d+\/(?:clientFilesCourse|clientFilesQuestion|generatedFilesQuestion|file|preview\/file)\/.+$/.test(
      relative,
    ) ||
    /^question\/\d+\/submission\/\d+\/file\/.+$/.test(relative) ||
    /^(?:sharedElements\/course\/\d+\/)?(?:cacheableElements\/[^/]+|elements)\/.+$/.test(
      relative,
    ) ||
    /^(?:cacheableElementExtensions\/[^/]+|elementExtensions)\/.+$/.test(relative)
  );
}

/** Rewrite redirects onto `http://preview.internal` so the sandbox browser stays on the proxy. */
export function rewritePreviewRedirect(response: Response, plUrl: string): Response {
  const location = response.headers.get('Location');
  if (!location) return response;
  let resolved: URL;
  try {
    resolved = new URL(location, plUrl);
  } catch {
    return response;
  }
  const plOrigin = new URL(plUrl).origin;
  if (resolved.origin !== plOrigin) return response;
  const headers = new Headers(response.headers);
  headers.set(
    'Location',
    `${PREVIEW_ORIGIN}${resolved.pathname}${resolved.search}${resolved.hash}`,
  );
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
  onAssetsPrefix,
}: {
  context: PrairieLearnContext;
  sandbox: DurableObjectStub<CourseSandbox>;
  source: CourseSource;
  question: string;
  onAssetsPrefix?: (assetsPrefix: string) => Promise<void>;
}): Promise<ToolReply> {
  if (!context.courseId) {
    return {
      success: false,
      text: 'Question previews are unavailable. Reload the PrairieLearn page.',
    };
  }
  const qid = normalizeQuestionQid(question);
  if (!qid) {
    return { success: false, text: 'Provide a question directory path under questions/.' };
  }

  const [unsavedChanges, response] = await Promise.all([
    sandbox.hasUnsavedPathChanges(source, `questions/${qid}`).catch(() => false),
    fetch(
      new URL(
        `pl/course/${context.courseId}/course_agent/tools/preview_question`,
        context.plUrl.endsWith('/') ? context.plUrl : `${context.plUrl}/`,
      ),
      {
        method: 'POST',
        headers: { ...authHeaders(context), 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: qid }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      },
    ),
  ]);

  if (!response.ok) {
    if (response.status === 404 && unsavedChanges) {
      return {
        success: false,
        text: `PrairieLearn does not have a synced question named "${qid}" yet, and questions/${qid} has unsaved changes in your checkout. Save and sync the changes with request_changes first, then preview it.`,
      };
    }
    return { success: false, text: await errorMessage(response) };
  }

  const preview = QuestionPreviewResponseSchema.parse(await response.json());
  if (preview.assetsPrefix && preview.assetsPrefix !== '/assets') {
    await onAssetsPrefix?.(preview.assetsPrefix);
  }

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
