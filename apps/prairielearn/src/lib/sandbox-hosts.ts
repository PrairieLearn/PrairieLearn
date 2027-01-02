import type { IncomingMessage } from 'node:http';

import { IdSchema } from '@prairielearn/zod';

import { config } from './config.js';
import { type FeatureName, features } from './features/index.js';

export type SandboxHost =
  | { type: 'not-sandbox' }
  | { type: 'invalid-sandbox-host' }
  | { type: 'workspace'; workspaceId: string }
  | { type: 'question'; variantId: string };

function parseSandboxHostId(
  hostname: string,
  { baseDomain, prefix }: { baseDomain: string; prefix: string },
): string | null {
  const label = hostname.slice(0, -(baseDomain.length + 1));
  if (!label.startsWith(prefix) || !/^\d+$/.test(label.slice(prefix.length))) return null;
  return IdSchema.safeParse(label.slice(prefix.length)).data ?? null;
}

function classifySandboxHost(hostname: string): SandboxHost {
  const normalizedHostname = hostname.toLowerCase().replace(/\.$/, '');
  const isCoveredBy = (baseDomain: string) =>
    normalizedHostname === baseDomain || normalizedHostname.endsWith(`.${baseDomain}`);

  const parseId = (baseDomain: string | null, prefix: string) =>
    baseDomain != null && isCoveredBy(baseDomain)
      ? parseSandboxHostId(normalizedHostname, { baseDomain, prefix })
      : null;

  // Workspaces and questions may share a base domain, so a host is only invalid once neither
  // kind recognizes it.
  const workspaceBaseDomain = config.workspaceSandboxBaseDomain?.toLowerCase() ?? null;
  const questionBaseDomain = config.questionSandboxBaseDomain?.toLowerCase() ?? null;

  const workspaceId = parseId(workspaceBaseDomain, 'w');
  if (workspaceId != null) return { type: 'workspace', workspaceId };

  const variantId = parseId(questionBaseDomain, 'v');
  if (variantId != null) return { type: 'question', variantId };

  const isSandboxHost = [workspaceBaseDomain, questionBaseDomain].some(
    (baseDomain) => baseDomain != null && isCoveredBy(baseDomain),
  );
  return { type: isSandboxHost ? 'invalid-sandbox-host' : 'not-sandbox' };
}

export function classifySandboxRequestHost(req: Pick<IncomingMessage, 'headers'>): SandboxHost {
  const host = req.headers.host;
  if (host == null) return { type: 'not-sandbox' };

  try {
    return classifySandboxHost(new URL(`http://${host}`).hostname);
  } catch {
    return { type: 'not-sandbox' };
  }
}

/** Accepts requests a sandbox host makes to itself, including its own navigations. */
export function isSameOriginSandboxRequest(
  req: Pick<IncomingMessage, 'headers'>,
  sandboxOrigin: string,
): boolean {
  const { origin } = req.headers;
  return (
    origin === sandboxOrigin || (origin == null && req.headers['sec-fetch-site'] === 'same-origin')
  );
}

export function getTrustedPrairieLearnOrigin(): string {
  if (config.serverCanonicalHost == null) {
    throw new Error('serverCanonicalHost is not configured');
  }
  return new URL(config.serverCanonicalHost).origin;
}

export interface SandboxFeatureLocals {
  institution?: { id: string };
  course?: { id: string; institution_id?: string };
  course_instance?: { id: string };
  authn_user?: { id: string };
}

/**
 * The config switch controls host routing at the deployment level; the feature flag controls
 * rollout only in environments where sandbox hosts have been configured.
 */
export async function areSandboxHostsEnabled({
  hostMode,
  featureName,
  locals,
}: {
  hostMode: 'same-origin' | 'cross-origin';
  featureName: FeatureName;
  locals: SandboxFeatureLocals;
}): Promise<boolean> {
  const institution =
    locals.institution ??
    (locals.course?.institution_id == null ? undefined : { id: locals.course.institution_id });

  return (
    hostMode === 'cross-origin' &&
    (await features.enabledFromLocals(featureName, { ...locals, institution }))
  );
}
