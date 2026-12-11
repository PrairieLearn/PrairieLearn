import { config } from '../../../lib/config.js';

/** Where the authorization server is mounted. Its issuer is this path on PrairieLearn's origin. */
export const OAUTH_PATH = '/pl/oauth';
export const MCP_PATH = '/pl/mcp';

/**
 * What a connected agent can be allowed to do, as shown to the user who approves it. These are
 * the scopes of the MCP server's access tokens.
 */
export const OAUTH_SCOPES = {
  'skills:read': "Read PrairieLearn's guides for working with and managing courses",
  'course:sync':
    'Sync courses you can edit, so that changes pushed to their repositories take effect',
  'course_data:read':
    "Read data from your courses, such as assessments and students' scores, as your role allows",
  'course_data:write':
    'Modify course data (such as issues, student labels, publishing extensions, and assessment time limits) as your role allows',
} as const;

export type OauthScope = keyof typeof OAUTH_SCOPES;

/** Short labels for scope badges on the user settings page. */
export const OAUTH_SCOPE_LABELS: Record<OauthScope, string> = {
  'skills:read': 'Read PrairieLearn guides',
  'course:sync': 'Sync courses',
  'course_data:read': 'Read course data',
  'course_data:write': 'Modify course data',
};

export const OAUTH_SCOPE_NAMES = Object.keys(OAUTH_SCOPES) as OauthScope[];

export function getOrigin() {
  const host = config.serverCanonicalHost ?? `http://localhost:${config.serverPort}`;
  return host.replace(/\/+$/, '');
}

export function getOauthIssuer() {
  return `${getOrigin()}${OAUTH_PATH}`;
}

/** The MCP server's URL. Tokens are issued for this resource (RFC 8707) and accepted nowhere else. */
export function getMcpResource() {
  return `${getOrigin()}${MCP_PATH}`;
}

export function isMcpResource(resource: unknown): resource is string {
  if (typeof resource !== 'string') return false;
  const mcp = getMcpResource();
  return resource === mcp || resource === `${mcp}/`;
}

const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]']);

export function isLoopbackHostname(hostname: string) {
  return LOOPBACK_HOSTNAMES.has(hostname);
}

/** Strips control and bidi formatting characters and caps length for UI display. */
export function sanitizeClientName(name: string | undefined): string | null {
  if (!name) return null;
  const cleaned = name
    // oxlint-disable-next-line no-control-regex -- Strip ASCII and Unicode control characters from external metadata.
    .replace(/[\u0000-\u001F\u007F-\u009F\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned ? cleaned.slice(0, 100) : null;
}

export function clientHostFromId(clientId: string): string | null {
  return URL.parse(clientId)?.host ?? null;
}
