import cookieParser from 'cookie-parser';
import {
  type ErrorRequestHandler,
  type NextFunction,
  type Request,
  type Response,
  Router,
} from 'express';
import asyncHandler from 'express-async-handler';

import * as Sentry from '@prairielearn/sentry';

import { setLocalsFromConfig } from '../lib/config.js';
import { type SandboxHost, classifySandboxRequestHost } from '../lib/sandbox-hosts.js';
import {
  getSandboxCookieOptions,
  getSandboxSessionCookieMaxAgeMilliseconds,
} from '../lib/sandbox-session.js';
import { PostgresSessionStore } from '../lib/session-store.js';
import {
  WORKSPACE_SANDBOX_COOKIE_NAME,
  WORKSPACE_SANDBOX_SESSION_COOKIE_NAME,
  type WorkspaceSandboxSession,
  areWorkspaceSpecificHostsEnabled,
  generateWorkspaceSandboxCookie,
  generateWorkspaceSandboxSessionCookie,
  getWorkspaceSandboxCookieMaxAgeMilliseconds,
  getWorkspaceSandboxSession,
  redeemWorkspaceSandboxBootstrapToken,
  validateWorkspaceSandboxAccess,
  validateWorkspaceSandboxWebSocketAccess,
} from '../lib/workspace-sandbox.js';

import authn from './authn.js';
import authzWorkspace from './authzWorkspace.js';
import date from './date.js';
import {
  SANDBOX_RESPONSE_HEADERS,
  getSandboxFramingPolicy,
  loadSandboxSession,
  makeSandboxBootstrapHandlers,
  renderSandboxAuthorizationExpiredPage,
  renderSandboxUnavailablePage,
  requireSandboxUser,
} from './sandbox.js';
import { makeWorkspaceProxyMiddleware } from './workspaceProxy.js';

const WORKSPACE_SANDBOX_AUTHORIZATION_EXPIRED_MESSAGE =
  'prairielearn:workspace-authorization-expired';

const CONTAINER_PATH_REGEX = /^\/pl\/workspace\/([0-9]+)\/container\/(.*)/;

const WORKSPACE_SANDBOX_RESPONSE_HEADERS = {
  ...SANDBOX_RESPONSE_HEADERS,
  // The RStudio workspace proxy uses referrers to preserve HTTPS when rewriting redirects.
  // https://docs.posit.co/ide/server-pro/admin/access_and_security/running_with_a_proxy.html
  'Referrer-Policy': 'same-origin',
};

function sendWorkspaceNotFound(res: Response) {
  res
    .status(404)
    .type('html')
    .send(
      renderSandboxUnavailablePage({
        heading: 'Workspace unavailable',
        message:
          'Open this workspace from PrairieLearn to continue. Workspace links only work from within your PrairieLearn session.',
      }),
    );
}

function sendAuthorizationExpired(res: Response, status = 401) {
  res
    .status(status)
    .type('html')
    .send(
      renderSandboxAuthorizationExpiredPage({
        heading: 'Workspace connection expired',
        message: 'Your files remain saved. Return to PrairieLearn to reconnect.',
        messageType: WORKSPACE_SANDBOX_AUTHORIZATION_EXPIRED_MESSAGE,
      }),
    );
}

function isClientError(err: unknown): err is { status: number } {
  return (
    err != null &&
    typeof err === 'object' &&
    'status' in err &&
    typeof err.status === 'number' &&
    err.status >= 400 &&
    err.status < 500
  );
}

function getWorkspaceHost(res: Response): Extract<SandboxHost, { type: 'workspace' }> {
  return res.locals.workspaceSandboxHost;
}

function getWorkspaceSession(res: Response): WorkspaceSandboxSession {
  return res.locals.workspaceSandboxSession;
}

function setWorkspaceAuthorizationCookie(res: Response, workspaceId: string) {
  res.cookie(
    WORKSPACE_SANDBOX_COOKIE_NAME,
    generateWorkspaceSandboxCookie({ workspaceId }),
    getSandboxCookieOptions({ maxAge: getWorkspaceSandboxCookieMaxAgeMilliseconds() }),
  );
}

function setWorkspaceSessionCookie(
  res: Response,
  session: Pick<
    WorkspaceSandboxSession,
    'authorization_cookies' | 'public_question_endpoint' | 'session_id' | 'workspace_id'
  >,
) {
  res.cookie(
    WORKSPACE_SANDBOX_SESSION_COOKIE_NAME,
    generateWorkspaceSandboxSessionCookie({
      authorizationCookies: session.authorization_cookies,
      publicQuestionEndpoint: session.public_question_endpoint,
      sessionId: session.session_id,
      workspaceId: session.workspace_id,
    }),
    getSandboxCookieOptions({ maxAge: getSandboxSessionCookieMaxAgeMilliseconds() }),
  );
}

function checkWorkspaceAuthorizationCookie(req: Request, res: Response, next: NextFunction) {
  const access =
    req.headers.upgrade?.toLowerCase() === 'websocket'
      ? validateWorkspaceSandboxWebSocketAccess(req, req.params.workspace_id)
      : validateWorkspaceSandboxAccess(req, req.params.workspace_id);
  if (!access.authorized && access.reason !== 'unauthorized') {
    res.sendStatus(access.reason === 'invalid-origin' ? 403 : 404);
    return;
  }

  if (access.authorized) return next('router');

  next();
}

export function makeWorkspaceSandboxMiddleware({
  onProxyRequest,
}: {
  onProxyRequest?: (req: Request) => void;
} = {}) {
  const router = Router();
  const sessionStore = new PostgresSessionStore();
  const privateWorkspaceAuthorization = authzWorkspace({ publicQuestionEndpoint: false });
  const publicWorkspaceAuthorization = authzWorkspace({ publicQuestionEndpoint: true });

  // The short-lived authorization cookie keeps normal proxy requests off the database. After it
  // expires, the longer-lived sandbox session cookie lets us reauthorize and renew it without
  // reloading the workspace iframe.
  const workspaceSessionAuthorizationRouter = Router({ mergeParams: true });
  workspaceSessionAuthorizationRouter.use(
    asyncHandler(async (req, res, next) => {
      setLocalsFromConfig(res.locals);
      res.locals.workspace_id = req.params.workspace_id;

      const sandboxSession = getWorkspaceSandboxSession(req, req.params.workspace_id);
      if (
        sandboxSession == null ||
        !(await loadSandboxSession(req, sandboxSession, sessionStore))
      ) {
        sendAuthorizationExpired(res);
        return;
      }

      res.locals.workspaceSandboxSession = sandboxSession;
      next();
    }),
  );
  const authorizationChecks = Router({ mergeParams: true });
  authorizationChecks.use(date, authn, requireSandboxUser);
  authorizationChecks.use((req, res, next) => {
    const authorization = getWorkspaceSession(res).public_question_endpoint
      ? publicWorkspaceAuthorization
      : privateWorkspaceAuthorization;
    authorization(req, res, next);
  });
  workspaceSessionAuthorizationRouter.use((req, res, next) => {
    // Express deprecates one redirect overload; we wrap the method without calling that overload.
    /* oxlint-disable typescript/no-deprecated */
    const originalSend = res.send;
    const originalRedirect = res.redirect.bind(res);
    const restoreResponse = () => {
      res.send = originalSend;
      res.redirect = originalRedirect;
    };
    // These middlewares either call next() on success or respond with a main-site login,
    // password, or denial page. Those pages cannot be served from the workspace host.
    // Limit interception to this chain so container responses and redirects are unaffected.
    const sendFailure = () => {
      const status = res.statusCode === 403 ? 403 : 401;
      restoreResponse();
      res.removeHeader('HX-Redirect');
      sendAuthorizationExpired(res, status);
      return res;
    };
    res.send = sendFailure;
    res.redirect = () => {
      sendFailure();
    };
    /* oxlint-enable typescript/no-deprecated */
    authorizationChecks(req, res, (err) => {
      restoreResponse();
      if (isClientError(err) && (err.status === 401 || err.status === 403)) {
        sendAuthorizationExpired(res, err.status);
        return;
      }
      next(err);
    });
  });
  workspaceSessionAuthorizationRouter.use(
    asyncHandler(async (_req, res, next) => {
      if (!(await areWorkspaceSpecificHostsEnabled(res.locals))) {
        sendAuthorizationExpired(res);
        return;
      }

      next();
    }),
  );

  const workspaceAuthorizationRouter = Router({ mergeParams: true });
  workspaceAuthorizationRouter.use(checkWorkspaceAuthorizationCookie);
  workspaceAuthorizationRouter.use(workspaceSessionAuthorizationRouter);
  workspaceAuthorizationRouter.use((_req, res, next) => {
    const sandboxSession = getWorkspaceSession(res);
    setWorkspaceSessionCookie(res, sandboxSession);
    setWorkspaceAuthorizationCookie(res, sandboxSession.workspace_id);
    next();
  });

  router.use((req, res, next) => {
    const workspaceHost = classifySandboxRequestHost(req);
    if (workspaceHost.type === 'not-sandbox' || workspaceHost.type === 'question') {
      return next('router');
    }

    res.set({
      ...WORKSPACE_SANDBOX_RESPONSE_HEADERS,
      'Cache-Control': 'no-store',
      'Content-Security-Policy': getSandboxFramingPolicy(),
    });
    if (workspaceHost.type === 'invalid-sandbox-host') {
      sendWorkspaceNotFound(res);
      return;
    }

    res.locals.workspaceSandboxHost = workspaceHost;
    next();
  });
  router.use(cookieParser());

  router.post(
    '/bootstrap',
    ...makeSandboxBootstrapHandlers({
      title: 'Opening workspace',
      sendAuthorizationExpired,
      redeem: async (token, res) => {
        const payload = await redeemWorkspaceSandboxBootstrapToken(
          token,
          getWorkspaceHost(res).workspaceId,
        );
        if (payload == null) return null;

        setWorkspaceSessionCookie(res, payload);
        setWorkspaceAuthorizationCookie(res, payload.workspace_id);
        return `/pl/workspace/${payload.workspace_id}/container/`;
      },
    }),
  );

  router.use(
    '/pl/workspace/:workspace_id(\\d+)/container',
    workspaceAuthorizationRouter,
    (req, res, next) => {
      onProxyRequest?.(req);
      // Container assets retain their own cache policy; PL-generated responses remain no-store.
      res.removeHeader('Cache-Control');
      next();
    },
    makeWorkspaceProxyMiddleware(CONTAINER_PATH_REGEX, {
      cookieDomainRewrite: '',
      rewriteContainerCookiesForCrossOrigin: true,
      noStoreWithOwnCookies: true,
      // Keep container service workers scoped below /container/, away from /bootstrap.
      removeResponseHeaders: ['X-Frame-Options', 'Service-Worker-Allowed'],
      responseHeaders: WORKSPACE_SANDBOX_RESPONSE_HEADERS,
      appendResponseHeaders: {
        // IDEs can nest same-workspace frames beneath the trusted PrairieLearn page.
        'Content-Security-Policy': getSandboxFramingPolicy(),
        Vary: 'Origin, Sec-Fetch-Site, Sec-Fetch-Mode, Sec-Fetch-Dest',
      },
    }),
  );

  router.use((_req, res) => {
    sendWorkspaceNotFound(res);
  });

  router.use(((err, req, res, next) => {
    if (classifySandboxRequestHost(req).type === 'not-sandbox') {
      next(err);
      return;
    }

    if (res.headersSent) {
      next(err);
      return;
    }

    res.set('Cache-Control', 'no-store');
    if (isClientError(err)) {
      if (err.status === 401) {
        sendAuthorizationExpired(res);
      } else {
        res.sendStatus(err.status);
      }
      return;
    }

    Sentry.captureException(err);
    res.status(500).send('Workspace request failed');
  }) satisfies ErrorRequestHandler);

  return router;
}
