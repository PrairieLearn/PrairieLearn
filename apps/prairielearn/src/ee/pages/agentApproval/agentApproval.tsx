import { Router } from 'express';
import { errors } from 'oidc-provider';
import { z } from 'zod';

import { HttpStatusError } from '@prairielearn/error';
import { logger } from '@prairielearn/logger';
import { runInTransactionAsync } from '@prairielearn/postgres';
import { parseRequestBody } from '@prairielearn/zod';

import { PageLayout } from '../../../components/PageLayout.js';
import { features } from '../../../lib/features/index.js';
import { typedAsyncHandler } from '../../../lib/res-locals.js';
import {
  OAUTH_SCOPES,
  OAUTH_SCOPE_NAMES,
  type OauthScope,
  clientHostFromId,
  getMcpResource,
  isLoopbackHostname,
  isMcpResource,
  sanitizeClientName,
} from '../../mcp/oauth/config.js';
import { getOauthProvider } from '../../mcp/oauth/provider.js';
import {
  deleteOauthGrantsForUserAndClient,
  updateOauthGrantClientName,
} from '../../models/oauth-record.js';

const router = Router();

/**
 * Classifies the redirect target as a local app or external website.
 */
function redirectTarget(redirectUri: string) {
  const url = new URL(redirectUri);
  if (url.protocol === 'http:' && isLoopbackHostname(url.hostname)) {
    return { website: null, local: url.hostname };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { website: null, local: url.host ? `${url.protocol}//${url.host}` : redirectUri };
  }
  return { website: url.host, local: null };
}

/**
 * The supported scopes the agent asked for, which are the ones the user is asked to allow.
 */
function requestedScopes(scope: unknown): OauthScope[] {
  const requested = new Set(typeof scope === 'string' ? scope.split(' ') : []);
  return OAUTH_SCOPE_NAMES.filter((name) => requested.has(name));
}

function ApprovalForm({
  clientName,
  clientHost,
  redirectUri,
  scopes,
  userName,
  csrfToken,
}: {
  clientName: string;
  clientHost: string | null;
  redirectUri: string;
  scopes: OauthScope[];
  userName: string;
  csrfToken: string;
}) {
  const { website, local } = redirectTarget(redirectUri);
  return (
    <div className="card mx-auto" style={{ maxWidth: '36rem' }}>
      <div className="card-body">
        <h1 className="h4">Connect {clientName} to PrairieLearn?</h1>
        <p className="text-muted">
          You are signed in as {userName}. If you allow this, you'll return to{' '}
          {website ? (
            <strong>{website}</strong>
          ) : (
            <>
              an app on this computer, at <strong>{local}</strong>
            </>
          )}
          .
        </p>
        {website ? (
          <div className="alert alert-warning" role="alert">
            <i className="bi bi-exclamation-triangle me-2" aria-hidden="true" />
            This agent's access will go to <strong>{website}</strong>.
            {clientHost ? (
              <>
                {' '}
                App details come from <strong>{clientHost}</strong>.
              </>
            ) : null}{' '}
            Only continue if you started this from an agent on that site.
          </div>
        ) : (
          <p className="small text-muted">
            {clientHost ? (
              <>
                App details come from <strong>{clientHost}</strong>.{' '}
              </>
            ) : null}
            Only continue if you started connecting this app yourself on this computer.
          </p>
        )}
        <h2 className="h6">This agent will be able to</h2>
        <ul>
          {scopes.map((scope) => (
            <li key={scope}>{OAUTH_SCOPES[scope]}</li>
          ))}
        </ul>
        <p className="small text-muted">Access ends after 30 days unused, or after 90 days.</p>
        <form method="POST" className="d-flex justify-content-end gap-2">
          <input type="hidden" name="__csrf_token" value={csrfToken} />
          <button type="submit" name="__action" value="deny" className="btn btn-outline-secondary">
            Cancel
          </button>
          <button type="submit" name="__action" value="approve" className="btn btn-primary">
            Allow
          </button>
        </form>
      </div>
    </div>
  );
}

router.use(
  typedAsyncHandler<'plain'>(async (req, res, next) => {
    const { authn_user } = res.locals;
    const enabled = await features.enabled('mcp-server', {
      institution_id: authn_user.institution_id,
      user_id: authn_user.id,
    });
    if (!enabled) throw new HttpStatusError(403, 'Connecting agents is not turned on for you.');
    next();
  }),
);

async function loadInteractionDetails(
  req: Parameters<ReturnType<typeof getOauthProvider>['interactionDetails']>[0],
  res: Parameters<ReturnType<typeof getOauthProvider>['interactionDetails']>[1],
) {
  const provider = getOauthProvider();
  try {
    return { provider, details: await provider.interactionDetails(req, res) };
  } catch (err) {
    if (err instanceof errors.SessionNotFound) {
      throw new HttpStatusError(
        400,
        'This connection request expired. Start connecting again from your agent.',
      );
    }
    throw err;
  }
}

const PostBodySchema = z.object({ __action: z.enum(['approve', 'deny']) });

async function findClient(provider: ReturnType<typeof getOauthProvider>, clientId: string) {
  try {
    const client = await provider.Client.find(clientId);
    if (!client) throw new HttpStatusError(400, 'This app cannot be identified by PrairieLearn.');
    return client;
  } catch (err) {
    if (err instanceof errors.InvalidClient || err instanceof errors.InvalidClientMetadata) {
      logger.warn('OAuth client metadata document error during approval', {
        client_id: clientId,
        error: err.error_description,
      });
      throw new HttpStatusError(400, 'This app cannot be identified by PrairieLearn.');
    }
    throw err;
  }
}

router.get(
  '/:uid',
  typedAsyncHandler<'plain'>(async (req, res) => {
    const {
      provider,
      details: { params },
    } = await loadInteractionDetails(req, res);
    const scopes = requestedScopes(params.scope);
    if (scopes.length === 0) {
      await provider.interactionFinished(req, res, {
        error: 'invalid_scope',
        error_description: 'No supported scope was requested.',
      });
      return;
    }
    const client = await findClient(provider, z.string().parse(params.client_id));
    const { authn_user } = res.locals;
    res.send(
      PageLayout({
        resLocals: res.locals,
        pageTitle: 'Connect an agent',
        navContext: { type: 'plain', page: 'user_settings' },
        content: (
          <ApprovalForm
            clientName={sanitizeClientName(client.clientName) ?? 'An unnamed app'}
            clientHost={clientHostFromId(client.clientId)}
            redirectUri={z.string().parse(params.redirect_uri)}
            scopes={scopes}
            userName={authn_user.name ?? authn_user.uid}
            csrfToken={res.locals.__csrf_token}
          />
        ),
      }),
    );
  }),
);

router.post(
  '/:uid',
  typedAsyncHandler<'plain'>(async (req, res) => {
    const { __action } = parseRequestBody(req, PostBodySchema);
    const {
      provider,
      details: { params },
    } = await loadInteractionDetails(req, res);
    if (__action === 'deny') {
      await provider.interactionFinished(req, res, {
        error: 'access_denied',
        error_description: 'The user did not allow the connection.',
      });
      return;
    }

    const scopesList = requestedScopes(params.scope);
    if (scopesList.length === 0) {
      await provider.interactionFinished(req, res, {
        error: 'invalid_scope',
        error_description: 'No supported scope was requested.',
      });
      return;
    }

    const clientId = z.string().parse(params.client_id);
    const client = await findClient(provider, clientId);

    const accountId = res.locals.authn_user.id;
    const grant = new provider.Grant({ accountId, clientId });
    // The scopes are the MCP server's, and its tokens are the only ones issued. The library also
    // has to know them as its own, because agents name them when they authorize, and then expects
    // them granted as its own too.
    const scopes = scopesList.join(' ');
    grant.addOIDCScope(scopes);
    grant.addResourceScope(getMcpResource(), scopes);
    if (isMcpResource(params.resource) && params.resource !== getMcpResource()) {
      grant.addResourceScope(params.resource, scopes);
    }
    const grantId = await runInTransactionAsync(async () => {
      const savedGrantId = await grant.save();
      await updateOauthGrantClientName({
        id: savedGrantId,
        client_name: sanitizeClientName(client.clientName),
      });
      await deleteOauthGrantsForUserAndClient({
        user_id: accountId,
        client_id: clientId,
        keep_grant_id: savedGrantId,
      });
      return savedGrantId;
    });
    await provider.interactionFinished(req, res, {
      // PrairieLearn's session says who the user is. The library keeps a session of its own, which
      // is made to end with the browser's so that it can't outlast PrairieLearn's and approve a
      // later request as someone who has signed out. If it holds a different user anyway, the
      // library ends it before continuing.
      login: { accountId, remember: false },
      consent: { grantId },
    });
  }),
);

export default router;
