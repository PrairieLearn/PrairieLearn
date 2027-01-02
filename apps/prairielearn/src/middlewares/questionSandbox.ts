import {
  type ErrorRequestHandler,
  type NextFunction,
  type Request,
  type Response,
  Router,
} from 'express';
import asyncHandler from 'express-async-handler';
import onHeaders from 'on-headers';
import { z } from 'zod';

import { HttpStatusError } from '@prairielearn/error';
import { logger } from '@prairielearn/logger';
import { loadSqlEquiv, queryOptionalRow } from '@prairielearn/postgres';
import { IdSchema } from '@prairielearn/zod';

import { config } from '../lib/config.js';
import { idsEqual } from '../lib/id.js';
import {
  QUESTION_SANDBOX_SESSION_COOKIE_NAME,
  areQuestionSpecificHostsEnabled,
  generateQuestionSandboxSessionCookie,
  getQuestionSandboxOrigin,
  getQuestionSandboxSession,
  redeemQuestionSandboxBootstrapToken,
} from '../lib/question-sandbox.js';
import {
  type SandboxFeatureLocals,
  classifySandboxRequestHost,
  isSameOriginSandboxRequest,
} from '../lib/sandbox-hosts.js';
import {
  getSandboxCookieOptions,
  getSandboxSessionCookieMaxAgeMilliseconds,
} from '../lib/sandbox-session.js';
import { PostgresSessionStore } from '../lib/session-store.js';

import {
  SANDBOX_RESPONSE_HEADERS,
  getSandboxFramingPolicy,
  loadSandboxSession,
  makeSandboxBootstrapHandlers,
  renderSandboxAuthorizationExpiredPage,
  renderSandboxUnavailablePage,
  requireSandboxUser,
} from './sandbox.js';

const sql = loadSqlEquiv(import.meta.url);

const QUESTION_SANDBOX_AUTHORIZATION_EXPIRED_MESSAGE =
  'prairielearn:question-authorization-expired';

const STUDENT = '/pl/course_instance/:course_instance_id(\\d+)';
const INSTRUCTOR = `${STUDENT}/instructor`;
const COURSE = '/pl/course/:course_id(\\d+)';
const PUBLIC = '/pl/public/course/:course_id(\\d+)';

const INSTANCE_QUESTION = '/instance_question/:instance_question_id(\\d+)';
const QUESTION = '/question/:question_id(\\d+)';
const SHARED_ELEMENTS = '/sharedElements/course/:producing_course_id(\\d+)';

const VARIANT_FILES = [
  '/clientFilesQuestion/*',
  '/generatedFilesQuestion/variant/:variant_id(\\d+)/*',
  '/generatedFilesQuestion/submission/:submission_id(\\d+)/*',
  '/submission/:submission_id(\\d+)/file/*',
];
const QUESTION_FILES = [...VARIANT_FILES, '/clientFilesCourse/*', '/file/*', '/text/*'];
const ELEMENT_FILES = ['/elements/*', '/cacheableElements/:cachebuster/*'];
const COURSE_FILES = [
  '/clientFilesCourse/*',
  ...ELEMENT_FILES,
  ...ELEMENT_FILES.map((path) => SHARED_ELEMENTS + path),
  '/elementExtensions/*',
  '/cacheableElementExtensions/:cachebuster/*',
];

function joinPaths(prefixes: string[], paths: string[]): string[] {
  return prefixes.flatMap((prefix) => paths.map((path) => prefix + path));
}

/**
 * The only application routes reachable on question hosts. Each path mirrors a route mounted in
 * `server.ts`, which still authorizes the request and serves the file.
 */
const STUDENT_PATHS = joinPaths([STUDENT + INSTANCE_QUESTION], QUESTION_FILES).concat(
  joinPaths([STUDENT], COURSE_FILES),
);
const OTHER_PATHS = [
  ...joinPaths([INSTRUCTOR + INSTANCE_QUESTION], QUESTION_FILES),
  ...joinPaths(
    [INSTRUCTOR + QUESTION, COURSE + QUESTION],
    [...QUESTION_FILES, '/preview/file/*', '/preview/text/*'],
  ),
  ...joinPaths([INSTRUCTOR, COURSE], COURSE_FILES),
  ...joinPaths([PUBLIC + QUESTION], VARIANT_FILES),
  ...joinPaths([PUBLIC], ELEMENT_FILES),
];

const PathParamsSchema = z.object({
  course_id: IdSchema.optional(),
  course_instance_id: IdSchema.optional(),
  instance_question_id: IdSchema.optional(),
  producing_course_id: IdSchema.optional(),
  question_id: IdSchema.optional(),
  submission_id: IdSchema.optional(),
  variant_id: IdSchema.optional(),
});

const VariantBindingSchema = z.object({
  course_has_requested_instance: z.boolean(),
  course_id: IdSchema,
  course_instance_id: IdSchema.nullable(),
  instance_question_id: IdSchema.nullable(),
  institution_id: IdSchema,
  question_course_id: IdSchema,
  question_id: IdSchema,
  variant_has_requested_submission: z.boolean(),
});

function getHostVariantId(res: Response): string {
  return res.locals.questionSandboxVariantId;
}

/**
 * Replaces whatever the application was about to send with a page that is safe to show on a
 * question host. Uses `res.end` because `res.send` may be wrapped by `restrictResponse`.
 */
function sendFailure(res: Response, status: number) {
  res.removeHeader('Content-Disposition');
  res.removeHeader('HX-Redirect');
  res.set('Cache-Control', 'no-store');
  res.status(status).type('html');

  if (status === 401 || status === 403) {
    res.end(
      renderSandboxAuthorizationExpiredPage({
        heading: 'Question connection expired',
        message: 'Return to PrairieLearn to reconnect.',
        messageType: QUESTION_SANDBOX_AUTHORIZATION_EXPIRED_MESSAGE,
      }),
    );
    return;
  }

  res.end(
    renderSandboxUnavailablePage({
      heading: 'Question content unavailable',
      message:
        status === 404
          ? 'Open this question from PrairieLearn to continue. Question links only work from within your PrairieLearn session.'
          : 'This content could not be loaded. Return to PrairieLearn and try again.',
    }),
  );
}

/**
 * Lets only file contents out of the application routes. They send files as streams or buffers,
 * so a redirect or any other body is a main-site login, password, denial, or error page, whatever
 * its status code. None of those may be shown on a host that runs untrusted content.
 */
function restrictResponse(_req: Request, res: Response, next: NextFunction) {
  // Express deprecates one redirect overload; we wrap the method without calling that overload.
  /* oxlint-disable typescript/no-deprecated */
  const originalSend = res.send.bind(res);
  res.send = (body) => {
    if (Buffer.isBuffer(body) && res.statusCode < 400) return originalSend(body);
    sendFailure(res, res.statusCode < 400 ? 403 : res.statusCode);
    return res;
  };
  res.redirect = () => {
    sendFailure(res, 401);
  };
  /* oxlint-enable typescript/no-deprecated */

  // Authorization middleware sets and clears main-site cookies, which don't belong on this host.
  onHeaders(res, () => {
    res.removeHeader('Set-Cookie');
  });
  next();
}

/** Rejects paths that refer to anything other than the host's own variant. */
function bindToVariant({ isStudentPath }: { isStudentPath: boolean }) {
  return asyncHandler(async (req, res, next) => {
    const { data: params } = PathParamsSchema.safeParse(req.params);
    if (params == null) {
      sendFailure(res, 404);
      return;
    }

    const hostVariantId = getHostVariantId(res);
    const binding = await queryOptionalRow(
      sql.select_variant_binding,
      {
        course_instance_id: params.course_instance_id ?? null,
        submission_id: params.submission_id ?? null,
        variant_id: hostVariantId,
      },
      VariantBindingSchema,
    );
    if (binding == null) {
      sendFailure(res, 404);
      return;
    }

    const matches = (requested: string | undefined, actual: string | null) =>
      requested == null || (actual != null && idsEqual(requested, actual));
    const isBound =
      matches(params.variant_id, hostVariantId) &&
      matches(params.course_id, binding.course_id) &&
      matches(params.question_id, binding.question_id) &&
      matches(params.producing_course_id, binding.question_course_id) &&
      matches(params.instance_question_id, binding.instance_question_id) &&
      (params.submission_id == null || binding.variant_has_requested_submission) &&
      // Staff can preview a variant from any instance of its course.
      (isStudentPath
        ? matches(params.course_instance_id, binding.course_instance_id)
        : params.course_instance_id == null || binding.course_has_requested_instance);
    if (!isBound) {
      sendFailure(res, 404);
      return;
    }

    res.locals.questionSandboxFeatureLocals = {
      course: { id: binding.course_id, institution_id: binding.institution_id },
      course_instance:
        params.course_instance_id == null ? undefined : { id: params.course_instance_id },
    } satisfies SandboxFeatureLocals;
    next();
  });
}

/**
 * Handles requests to question hosts before any main-site middleware runs. Requests for allowed
 * files continue to the normal application routes; everything else ends here.
 */
export function makeQuestionSandboxMiddleware() {
  const router = Router();
  const sessionStore = new PostgresSessionStore();

  router.use((req, res, next) => {
    const host = classifySandboxRequestHost(req);
    if (host.type !== 'question') return next('router');

    if (config.questionHostMode !== 'cross-origin') {
      res.status(404).send('Not Found');
      return;
    }

    res.set({
      ...SANDBOX_RESPONSE_HEADERS,
      'Cache-Control': 'no-store',
      'Content-Security-Policy': getSandboxFramingPolicy(),
      'Cross-Origin-Resource-Policy': 'same-origin',
      'Referrer-Policy': 'strict-origin',
      Vary: 'Origin, Sec-Fetch-Site',
    });
    res.locals.questionSandboxVariantId = host.variantId;
    next();
  });

  router.post(
    '/bootstrap',
    ...makeSandboxBootstrapHandlers({
      title: 'Opening question',
      sendAuthorizationExpired: (res) => sendFailure(res, 401),
      redeem: async (token, res) => {
        const payload = await redeemQuestionSandboxBootstrapToken(token, getHostVariantId(res));
        if (payload == null) return null;

        // This cookie is only set here. Renewing it on file responses would make them
        // uncacheable, since it carries the session ID.
        res.cookie(
          QUESTION_SANDBOX_SESSION_COOKIE_NAME,
          generateQuestionSandboxSessionCookie(payload),
          getSandboxCookieOptions({ maxAge: getSandboxSessionCookieMaxAgeMilliseconds() }),
        );
        return payload.document_path;
      },
    }),
  );

  router.use((req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.set('Allow', 'GET, HEAD');
      sendFailure(res, 405);
      return;
    }
    if (
      !isSameOriginSandboxRequest(
        req,
        getQuestionSandboxOrigin({ variantId: getHostVariantId(res) }),
      )
    ) {
      res.sendStatus(403);
      return;
    }
    next();
  });

  const loadSession = asyncHandler(async (req, res, next) => {
    const sandboxSession = getQuestionSandboxSession(req, getHostVariantId(res));
    if (sandboxSession == null || !(await loadSandboxSession(req, sandboxSession, sessionStore))) {
      sendFailure(res, 401);
      return;
    }
    next();
  });
  const continueToApplication = (_req: Request, _res: Response, next: NextFunction) =>
    next('router');

  for (const [paths, isStudentPath] of [
    [STUDENT_PATHS, true],
    [OTHER_PATHS, false],
  ] as const) {
    for (const path of paths) {
      router.get(
        path,
        loadSession,
        bindToVariant({ isStudentPath }),
        restrictResponse,
        continueToApplication,
      );
    }
  }

  router.use((_req, res) => {
    sendFailure(res, 404);
  });

  return router;
}

/** Runs after `authn` on question hosts, in place of the main site's CSRF token middleware. */
export function makeQuestionSandboxAccessMiddleware() {
  const router = Router();
  router.use((req, _res, next) => {
    next(classifySandboxRequestHost(req).type === 'question' ? undefined : 'router');
  });
  router.use(
    requireSandboxUser,
    asyncHandler(async (_req, res, next) => {
      const enabled = await areQuestionSpecificHostsEnabled({
        ...res.locals.questionSandboxFeatureLocals,
        authn_user: res.locals.authn_user,
      });
      if (!enabled) throw new HttpStatusError(403, 'Question-specific hosts are not enabled');

      // `extractPageContext` requires this to be a string, and some authorization middleware calls
      // it. Never generate a real token here: the main site would accept it.
      res.locals.__csrf_token = '';
      next();
    }),
  );
  return router;
}

/** Keeps the main site's error page, which includes navigation and user data, off question hosts. */
export const questionSandboxErrorHandler: ErrorRequestHandler = (err, req, res, next) => {
  if (
    classifySandboxRequestHost(req).type !== 'question' ||
    config.questionHostMode !== 'cross-origin' ||
    res.headersSent
  ) {
    next(err);
    return;
  }

  logger[err.status >= 500 ? 'error' : 'verbose']('Question host error', {
    err,
    id: res.locals.error_id,
    url: req.originalUrl,
    response_id: res.locals.response_id,
  });
  sendFailure(res, err.status);
};
