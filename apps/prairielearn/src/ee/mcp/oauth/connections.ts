import { z } from 'zod';

import { selectOauthGrantsForUser } from '../../models/oauth-record.js';

import { OAUTH_SCOPES, OAUTH_SCOPE_LABELS, type OauthScope, clientHostFromId } from './config.js';

// The parts of the library's grant payload that are shown to the user.
const GrantPayloadSchema = z.object({
  clientId: z.string(),
  iat: z.number(),
  resources: z.record(z.string(), z.string()).default({}),
});

/** The agents a user has connected, newest first, as their settings page lists them. */
export async function selectAgentConnections(user_id: string) {
  const grants = await selectOauthGrantsForUser(user_id);
  return grants.map((oauth_grant) => {
    const grant = GrantPayloadSchema.parse(oauth_grant.payload);
    const scopes = [...new Set(Object.values(grant.resources).join(' ').split(' '))];
    return {
      id: oauth_grant.id,
      name: oauth_grant.client_name ?? 'An unnamed app',
      host: clientHostFromId(grant.clientId),
      permissions: scopes
        .filter((scope): scope is OauthScope => Object.hasOwn(OAUTH_SCOPES, scope))
        .map((scope) => ({ label: OAUTH_SCOPE_LABELS[scope], description: OAUTH_SCOPES[scope] })),
      created_at: new Date(grant.iat * 1000),
      expires_at: oauth_grant.expires_at,
    };
  });
}
