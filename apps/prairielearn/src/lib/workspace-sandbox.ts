import type { IncomingMessage } from 'node:http';

import cookie from 'cookie';
import { z } from 'zod';

import { checkSignedToken, generateSignedToken } from '@prairielearn/signed-token';
import { IdSchema } from '@prairielearn/zod';

import {
  consumeWorkspaceBootstrapToken,
  insertWorkspaceBootstrapToken,
} from '../models/workspace-bootstrap-token.js';

import { config } from './config.js';
import { idsEqual } from './id.js';
import {
  type SandboxFeatureLocals,
  type SandboxHost,
  areSandboxHostsEnabled,
  classifySandboxRequestHost,
  isSameOriginSandboxRequest,
} from './sandbox-hosts.js';
import {
  SandboxSessionSchema,
  createSandboxBootstrapToken,
  hashSandboxBootstrapToken,
  readSandboxSessionCookie,
} from './sandbox-session.js';

const WORKSPACE_SANDBOX_AUTHORIZATION_COOKIE_PURPOSE = 'workspace-sandbox-authorization';
const WORKSPACE_SANDBOX_SESSION_COOKIE_PURPOSE = 'workspace-sandbox-session';

export const WORKSPACE_SANDBOX_COOKIE_NAME = '__Host-pl_workspace_authz';
export const WORKSPACE_SANDBOX_SESSION_COOKIE_NAME = '__Host-pl_workspace_session';

const WorkspaceSandboxSessionSchema = SandboxSessionSchema.extend({
  public_question_endpoint: z.boolean(),
  purpose: z.literal(WORKSPACE_SANDBOX_SESSION_COOKIE_PURPOSE),
  workspace_id: IdSchema,
});

export type WorkspaceSandboxSession = z.infer<typeof WorkspaceSandboxSessionSchema>;

export type WorkspaceSandboxAccessResult =
  | {
      authorized: true;
      workspaceHost: Extract<SandboxHost, { type: 'workspace' }>;
    }
  | {
      authorized: false;
      reason: 'invalid-host' | 'invalid-origin' | 'workspace-mismatch' | 'unauthorized';
    };

function validateWorkspaceSandboxHost(
  req: Pick<IncomingMessage, 'headers'>,
  expectedWorkspaceId: string,
): WorkspaceSandboxAccessResult {
  const workspaceId = IdSchema.safeParse(expectedWorkspaceId);
  if (!workspaceId.success) {
    return { authorized: false, reason: 'workspace-mismatch' };
  }

  const workspaceHost = classifySandboxRequestHost(req);
  if (workspaceHost.type !== 'workspace') {
    return { authorized: false, reason: 'invalid-host' };
  }
  if (!idsEqual(workspaceHost.workspaceId, workspaceId.data)) {
    return { authorized: false, reason: 'workspace-mismatch' };
  }

  return { authorized: true, workspaceHost };
}

function hasValidWorkspaceSandboxCookie(
  req: Pick<IncomingMessage, 'headers'>,
  workspaceId: string,
): boolean {
  const cookies = cookie.parse(req.headers.cookie ?? '');
  if (!Object.hasOwn(cookies, WORKSPACE_SANDBOX_COOKIE_NAME)) return false;

  return checkSignedToken(
    cookies[WORKSPACE_SANDBOX_COOKIE_NAME],
    getWorkspaceSandboxCookieData(workspaceId),
    config.secretKey,
    { maxAge: getWorkspaceSandboxCookieMaxAgeMilliseconds() },
  );
}

function getWorkspaceSandboxCookieData(workspaceId: string) {
  return {
    purpose: WORKSPACE_SANDBOX_AUTHORIZATION_COOKIE_PURPOSE,
    version: 1,
    workspace_id: IdSchema.parse(workspaceId),
  };
}

function getWorkspaceSandboxSessionData({
  workspaceId,
  sessionId,
  publicQuestionEndpoint,
  authorizationCookies,
}: {
  workspaceId: string;
  sessionId: string;
  publicQuestionEndpoint: boolean;
  authorizationCookies: Record<string, string>;
}): WorkspaceSandboxSession {
  return WorkspaceSandboxSessionSchema.parse({
    authorization_cookies: authorizationCookies,
    public_question_endpoint: publicQuestionEndpoint,
    purpose: WORKSPACE_SANDBOX_SESSION_COOKIE_PURPOSE,
    session_id: sessionId,
    version: 1,
    workspace_id: workspaceId,
  });
}

function getWorkspaceSandboxBaseDomain(): string {
  if (config.workspaceSandboxBaseDomain == null) {
    throw new Error('workspaceSandboxBaseDomain is not configured');
  }
  return config.workspaceSandboxBaseDomain.toLowerCase();
}

export function validateWorkspaceSandboxAccess(
  req: Pick<IncomingMessage, 'headers' | 'method'>,
  expectedWorkspaceId: string,
): WorkspaceSandboxAccessResult {
  const hostAccess = validateWorkspaceSandboxHost(req, expectedWorkspaceId);
  if (!hostAccess.authorized) return hostAccess;

  if (!isSameOriginSandboxRequest(req, getWorkspaceSandboxOrigin(hostAccess.workspaceHost))) {
    return { authorized: false, reason: 'invalid-origin' };
  }

  if (!hasValidWorkspaceSandboxCookie(req, hostAccess.workspaceHost.workspaceId)) {
    return { authorized: false, reason: 'unauthorized' };
  }

  return hostAccess;
}

export function validateWorkspaceSandboxWebSocketAccess(
  req: Pick<IncomingMessage, 'headers'>,
  expectedWorkspaceId: string,
): WorkspaceSandboxAccessResult {
  const hostAccess = validateWorkspaceSandboxHost(req, expectedWorkspaceId);
  if (!hostAccess.authorized) return hostAccess;

  const origin = req.headers.origin;
  if (origin == null) {
    return { authorized: false, reason: 'invalid-origin' };
  }

  try {
    if (new URL(origin).origin !== getWorkspaceSandboxOrigin(hostAccess.workspaceHost)) {
      return { authorized: false, reason: 'invalid-origin' };
    }
  } catch {
    return { authorized: false, reason: 'invalid-origin' };
  }

  if (!hasValidWorkspaceSandboxCookie(req, hostAccess.workspaceHost.workspaceId)) {
    return { authorized: false, reason: 'unauthorized' };
  }

  return hostAccess;
}

export function getWorkspaceSandboxHostname({ workspaceId }: { workspaceId: string }): string {
  const parsedWorkspaceId = IdSchema.parse(workspaceId);
  return `w${parsedWorkspaceId}.${getWorkspaceSandboxBaseDomain()}`;
}

export function getWorkspaceSandboxOrigin(workspace: { workspaceId: string }): string {
  return `https://${getWorkspaceSandboxHostname(workspace)}`;
}

export async function areWorkspaceSpecificHostsEnabled(
  locals: SandboxFeatureLocals,
): Promise<boolean> {
  return await areSandboxHostsEnabled({
    hostMode: config.workspaceHostMode,
    featureName: 'workspace-specific-hosts',
    locals,
  });
}

export function getWorkspaceSandboxCookieMaxAgeMilliseconds(): number {
  return config.workspaceAuthzCookieMaxAgeMilliseconds;
}

export function generateWorkspaceSandboxCookie({ workspaceId }: { workspaceId: string }): string {
  return generateSignedToken(getWorkspaceSandboxCookieData(workspaceId), config.secretKey);
}

export function generateWorkspaceSandboxSessionCookie({
  workspaceId,
  sessionId,
  publicQuestionEndpoint,
  authorizationCookies,
}: {
  workspaceId: string;
  sessionId: string;
  publicQuestionEndpoint: boolean;
  authorizationCookies: Record<string, string>;
}): string {
  return generateSignedToken(
    getWorkspaceSandboxSessionData({
      workspaceId,
      sessionId,
      publicQuestionEndpoint,
      authorizationCookies,
    }),
    config.secretKey,
  );
}

export function getWorkspaceSandboxSession(
  req: Pick<IncomingMessage, 'headers'>,
  expectedWorkspaceId: string,
): WorkspaceSandboxSession | null {
  const workspaceHost = classifySandboxRequestHost(req);
  if (workspaceHost.type !== 'workspace') return null;

  const workspaceId = IdSchema.safeParse(expectedWorkspaceId);
  if (!workspaceId.success || !idsEqual(workspaceHost.workspaceId, workspaceId.data)) return null;

  const session = readSandboxSessionCookie(
    req,
    WORKSPACE_SANDBOX_SESSION_COOKIE_NAME,
    WorkspaceSandboxSessionSchema,
  );
  if (session == null || !idsEqual(session.workspace_id, workspaceHost.workspaceId)) return null;

  return session;
}

export async function generateWorkspaceSandboxBootstrapToken({
  workspaceId,
  sessionId,
  publicQuestionEndpoint,
  authorizationCookies,
}: {
  workspaceId: string;
  sessionId: string;
  publicQuestionEndpoint: boolean;
  authorizationCookies: Record<string, string>;
}): Promise<string> {
  const { token, token_hash } = createSandboxBootstrapToken();
  await insertWorkspaceBootstrapToken({
    authorization_cookies: authorizationCookies,
    public_question_endpoint: publicQuestionEndpoint,
    session_id: sessionId,
    workspace_id: IdSchema.parse(workspaceId),
    token_hash,
  });
  return token;
}

export async function redeemWorkspaceSandboxBootstrapToken(token: string, workspaceId: string) {
  return await consumeWorkspaceBootstrapToken({
    token_hash: hashSandboxBootstrapToken(token),
    workspace_id: IdSchema.parse(workspaceId),
  });
}
