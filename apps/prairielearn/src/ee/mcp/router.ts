import {
  getOAuthProtectedResourceMetadataUrl,
  requireBearerAuth,
} from '@modelcontextprotocol/express';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { type NextFunction, type Request, type Response, Router } from 'express';
import asyncHandler from 'express-async-handler';
import { Redis } from 'ioredis';

import { HttpStatusError } from '@prairielearn/error';
import { logger } from '@prairielearn/logger';
import * as Sentry from '@prairielearn/sentry';

import { config } from '../../lib/config.js';
import { ipToMode } from '../../lib/exam-mode.js';
import { features } from '../../lib/features/index.js';
import { RedisRateLimiter } from '../../lib/redis-rate-limiter.js';
import { typedAsyncHandler } from '../../lib/res-locals.js';
import forbidAccessInExamMode from '../../middlewares/forbidAccessInExamMode.js';

import { mcpAuthFromAuthInfo, verifyAccessToken } from './auth.js';
import {
  MCP_PATH,
  OAUTH_PATH,
  OAUTH_SCOPE_NAMES,
  getMcpResource,
  getOauthIssuer,
} from './oauth/config.js';
import { getOauthProvider } from './oauth/provider.js';
import { buildMcpServer } from './server.js';

const TOKEN_REQUESTS_PER_MINUTE = 120;
const MCP_REQUESTS_PER_MINUTE = 120;

const resource = new URL(getMcpResource());
const resourceMetadataUrl = getOAuthProtectedResourceMetadataUrl(resource);
const oauth = getOauthProvider().callback();

const tokenLimiter = new RedisRateLimiter({
  redis: () => {
    const redis = new Redis<'legacy'>(config.nonVolatileRedisUrl!);
    redis.on('error', (err) => logger.error('OAuth token limiter Redis error', err));
    return redis;
  },
  keyPrefix: () => config.cacheKeyPrefix + 'oauth-token:',
  intervalSeconds: 60,
});

const mcpLimiter = new RedisRateLimiter({
  redis: () => {
    const redis = new Redis<'legacy'>(config.nonVolatileRedisUrl!);
    redis.on('error', (err) => logger.error('MCP request limiter Redis error', err));
    return redis;
  },
  keyPrefix: () => config.cacheKeyPrefix + 'mcp-req:',
  intervalSeconds: 60,
});

const rateLimitTokenEndpoint = asyncHandler(async (req, res, next) => {
  if (config.nonVolatileRedisUrl) {
    const used = await tokenLimiter.addToIntervalUsage(req.ip ?? 'unknown', 1);
    if (used > TOKEN_REQUESTS_PER_MINUTE) {
      res.status(429).set('Retry-After', '60').json({
        error: 'temporarily_unavailable',
        error_description: 'Too many requests from this address. Try again later.',
      });
      return;
    }
  }
  next();
});

const rateLimitMcpEndpoint = asyncHandler(async (req, res, next) => {
  if (config.nonVolatileRedisUrl && req.auth) {
    const { user_id } = mcpAuthFromAuthInfo(req.auth);
    const used = await mcpLimiter.addToIntervalUsage(user_id, 1);
    if (used > MCP_REQUESTS_PER_MINUTE) {
      res
        .status(429)
        .set('Retry-After', '60')
        .json({
          jsonrpc: '2.0',
          error: { code: -32000, message: 'Too many requests. Try again shortly.' },
          id: null,
        });
      return;
    }
  }
  next();
});

const forbidMcpInExamMode = asyncHandler(async (req, res, next) => {
  if (!req.auth) {
    next();
    return;
  }
  const { user_id, ip } = mcpAuthFromAuthInfo(req.auth);
  if (ip === null) {
    res.status(403).json({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'PrairieLearn could not determine the request IP address.' },
      id: null,
    });
    return;
  }
  const mode = await ipToMode({ ip, date: new Date(), authn_user_id: user_id });
  if (mode !== 'Public') {
    res.status(403).json({
      jsonrpc: '2.0',
      error: {
        code: -32000,
        message: 'PrairieLearn cannot be used through an agent during an exam.',
      },
      id: null,
    });
    return;
  }
  next();
});

/**
 * Unauthenticated MCP and non-browser OAuth endpoints mounted before session authentication.
 */
const router = Router();

// A client looks for the authorization server's metadata under `/.well-known` at the root, with
// the issuer's path appended (RFC 8414).
const OAUTH_METADATA_PATH = '/.well-known/oauth-authorization-server';
router.get(`${OAUTH_METADATA_PATH}${OAUTH_PATH}`, (req, res, next) => {
  req.url = `${OAUTH_PATH}${OAUTH_METADATA_PATH}`;
  next();
});
router.all(`${OAUTH_METADATA_PATH}${OAUTH_PATH}`, (_req, res) => {
  res.sendStatus(405);
});

function rejectCrossOriginOauth(req: Request, res: Response, next: NextFunction) {
  if (req.headers.origin !== undefined) {
    res.status(403).json({
      error: 'invalid_request',
      error_description: 'Cross-origin requests are not allowed.',
    });
    return;
  }
  next();
}

const oauthPublicRouter = Router();
oauthPublicRouter.use((req, res, next) => {
  if (req.method === 'OPTIONS') {
    if (req.headers.origin !== undefined) {
      res.status(403).json({
        error: 'invalid_request',
        error_description: 'Cross-origin requests are not allowed.',
      });
      return;
    }
    res.sendStatus(405);
    return;
  }
  next();
});
oauthPublicRouter.get(OAUTH_METADATA_PATH, oauth);
oauthPublicRouter.get('/jwks', oauth);
oauthPublicRouter.post('/token', rejectCrossOriginOauth, rateLimitTokenEndpoint, oauth);
oauthPublicRouter.post('/revoke', rejectCrossOriginOauth, rateLimitTokenEndpoint, oauth);
// Terminate unmatched methods on sessionless OAuth endpoints (and disabled DCR `/register`)
// so they never fall through to session authn/CSRF.
oauthPublicRouter.all(['/jwks', '/token', '/revoke'], (_req, res) => {
  res.sendStatus(405);
});
oauthPublicRouter.all('/register', (_req, res) => {
  res.sendStatus(404);
});
router.use(OAUTH_PATH, oauthPublicRouter);

// Tells a client which authorization server protects the MCP server (RFC 9728).
const resourceMetadataPath = new URL(resourceMetadataUrl).pathname;
router.get(resourceMetadataPath, (req, res) => {
  res.json({
    resource: resource.href,
    authorization_servers: [getOauthIssuer()],
    scopes_supported: OAUTH_SCOPE_NAMES,
    bearer_methods_supported: ['header'],
    resource_name: 'PrairieLearn',
  });
});
router.all(resourceMetadataPath, (_req, res) => {
  res.sendStatus(405);
});

function reportError(err: Error) {
  Sentry.captureException(err);
  logger.error('MCP server error', err);
}

// Each request gets its own server, so any PrairieLearn server can answer any request.
const mcpHandler = toNodeHandler(
  createMcpHandler((ctx) => buildMcpServer(mcpAuthFromAuthInfo(ctx.authInfo)), {
    // Client 4xx transport rejections (missing Content-Type/Accept, bad version) should not page Sentry.
    onerror: (err) => logger.verbose('MCP request rejected', { err }),
    maxSubscriptions: 0,
  }),
  { onerror: reportError },
);

router.all(
  MCP_PATH,
  (req, res, next) => {
    // Browser CORS is disabled, so reject requests carrying an Origin header per the MCP HTTP spec.
    if (req.headers.origin !== undefined) {
      res.status(403).json({
        jsonrpc: '2.0',
        error: { code: -32000, message: 'Cross-origin requests are not allowed.' },
        id: null,
      });
      return;
    }
    next();
  },
  requireBearerAuth({
    verifier: { verifyAccessToken },
    resourceMetadataUrl,
    expectedResource: resource,
  }),
  (req, _res, next) => {
    // The server is built from the token's details alone, so the caller's address rides along.
    if (req.auth) req.auth.extra = { ...req.auth.extra, ip: req.ip ?? null };
    next();
  },
  rateLimitMcpEndpoint,
  forbidMcpInExamMode,
  asyncHandler(async (req, res) => {
    await mcpHandler(req, res);
  }),
);
// Terminate unmatched subpaths under `/pl/mcp` so they never reach session authn.
router.use(MCP_PATH, (_req, res) => {
  res.sendStatus(404);
});

/**
 * Browser-facing OAuth routes (`/authorize` and session handoff), gated behind PrairieLearn login,
 * exam mode, and the `mcp-server` feature flag.
 */
export const mcpBrowserOauthRouter = Router();
const browserOauthGate = [
  forbidAccessInExamMode,
  typedAsyncHandler<'plain'>(async (req, res, next) => {
    const { authn_user } = res.locals;
    const enabled = await features.enabled('mcp-server', {
      institution_id: authn_user.institution_id,
      user_id: authn_user.id,
    });
    if (!enabled) {
      throw new HttpStatusError(403, 'AI agent connections are not enabled for your account.');
    }
    next();
  }),
];
const oauthBrowserSubrouter = Router();
oauthBrowserSubrouter.get('/authorize', ...browserOauthGate, oauth);
oauthBrowserSubrouter.get('/authorize/:uid', ...browserOauthGate, oauth);
// oidc-provider submits this self-hosted form (with its own XSRF token) when switching accounts.
oauthBrowserSubrouter.post('/session/end/confirm', ...browserOauthGate, oauth);
mcpBrowserOauthRouter.use(OAUTH_PATH, oauthBrowserSubrouter);

export default router;
