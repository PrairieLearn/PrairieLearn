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

const SCOPE_ICONS: Record<OauthScope, string> = {
  'skills:read': 'bi-book',
  'course:sync': 'bi-arrow-repeat',
  'course_data:read': 'bi-table',
};

function ApprovalForm({
  clientName,
  clientHost,
  redirectUri,
  scopes,
  userName,
  userUid,
  csrfToken,
}: {
  clientName: string;
  clientHost: string | null;
  redirectUri: string;
  scopes: OauthScope[];
  userName: string;
  userUid: string;
  csrfToken: string;
}) {
  const { website, local } = redirectTarget(redirectUri);
  return (
    <div className="mx-auto my-4 my-md-5" style={{ maxWidth: '32rem' }}>
      <div className="card shadow-sm rounded-3 overflow-hidden">
        <div className="px-4 pt-4 pb-3 text-center border-bottom bg-body-tertiary">
          <div className="d-inline-flex align-items-center gap-3 mb-3" aria-hidden="true">
            <span
              className="d-inline-flex align-items-center justify-content-center rounded-3 border bg-body shadow-sm text-body"
              style={{ width: '3rem', height: '3rem' }}
            >
              <i className={`bi ${website ? 'bi-globe2' : 'bi-terminal'} fs-4`} />
            </span>
            <i className="bi bi-arrow-left-right text-body-tertiary" />
            <span
              className="d-inline-flex align-items-center justify-content-center rounded-3 bg-primary text-white shadow-sm"
              style={{ width: '3rem', height: '3rem' }}
            >
              <i className="bi bi-mortarboard-fill fs-4" />
            </span>
          </div>
          <h1 className="h4 fw-semibold mb-2">Connect {clientName} to PrairieLearn</h1>
          <div className="d-inline-flex align-items-center gap-1 text-muted small">
            <i className="bi bi-person-circle me-1" aria-hidden="true" />
            <span>
              Signed in as <strong className="text-body fw-medium">{userName}</strong>
              {userName !== userUid ? ` (${userUid})` : ''}
            </span>
          </div>
        </div>

        <div className="card-body p-4 d-flex flex-column gap-3">
          {website && (
            <div className="alert alert-warning d-flex align-items-start gap-2 mb-0" role="alert">
              <i
                className="bi bi-exclamation-triangle-fill mt-1 flex-shrink-0"
                aria-hidden="true"
              />
              <div className="small">
                This agent's access will go to <strong>{website}</strong>.
                {clientHost ? (
                  <>
                    {' '}
                    App details come from <strong>{clientHost}</strong>.
                  </>
                ) : null}{' '}
                Only continue if you started this from an agent on that site.
              </div>
            </div>
          )}

          <div>
            <h2
              className="text-uppercase text-muted fw-semibold mb-2"
              style={{ fontSize: '0.75rem', letterSpacing: '0.04em' }}
            >
              Permissions requested
            </h2>
            <ul className="list-group list-group-flush border rounded-2 mb-0">
              {scopes.map((scope) => (
                <li
                  key={scope}
                  className="list-group-item d-flex align-items-start gap-3 py-2 px-3"
                >
                  <i
                    className={`bi ${SCOPE_ICONS[scope]} text-primary mt-1 flex-shrink-0`}
                    aria-hidden="true"
                  />
                  <span style={{ fontSize: '0.9375rem', lineHeight: 1.45 }}>
                    {OAUTH_SCOPES[scope]}
                  </span>
                </li>
              ))}
            </ul>
          </div>

          {!website && (
            <div className="rounded-2 bg-body-tertiary border px-3 py-2 small text-muted d-flex flex-column gap-1">
              <div className="d-flex align-items-center gap-2">
                <i className="bi bi-laptop flex-shrink-0" aria-hidden="true" />
                <span>
                  Returns to an app on this computer (<strong>{local}</strong>)
                </span>
              </div>
              {clientHost && (
                <div className="d-flex align-items-center gap-2">
                  <i className="bi bi-patch-check flex-shrink-0" aria-hidden="true" />
                  <span>
                    App details from <strong>{clientHost}</strong>
                  </span>
                </div>
              )}
            </div>
          )}

          <form method="POST" className="d-flex gap-2 pt-1">
            <input type="hidden" name="__csrf_token" value={csrfToken} />
            <button
              type="submit"
              name="__action"
              value="deny"
              className="btn btn-outline-secondary w-50"
            >
              Cancel
            </button>
            <button type="submit" name="__action" value="approve" className="btn btn-primary w-50">
              Allow access
            </button>
          </form>
        </div>
      </div>

      <p className="text-center text-muted small mt-3 mb-0">
        Access expires after 30 days unused, or after 90 days. You can disconnect anytime in
        Settings.
      </p>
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
            userUid={authn_user.uid}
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
