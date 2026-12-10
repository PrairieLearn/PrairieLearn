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
  OAUTH_SCOPE_NAMES,
  clientHostFromId,
  getMcpResource,
  isMcpResource,
  sanitizeClientName,
} from '../../mcp/oauth/config.js';
import { getOauthProvider } from '../../mcp/oauth/provider.js';
import { updateOauthGrantClientName } from '../../models/oauth-record.js';

import { ApprovalForm } from './agentApproval.html.js';

const router = Router();

router.use(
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

    const clientId = z.string().parse(params.client_id);
    const client = await findClient(provider, clientId);

    const accountId = res.locals.authn_user.id;
    const grant = new provider.Grant({ accountId, clientId });
    grant.addOIDCScope(OAUTH_SCOPE_NAMES.join(' '));
    // oidc-provider advertises `openid` in authorization-server metadata; reject it explicitly so
    // clients that request it do not bounce back to approval in a loop.
    grant.rejectOIDCScope('openid');
    grant.addResourceScope(getMcpResource(), OAUTH_SCOPE_NAMES.join(' '));
    const requestedResources = Array.isArray(params.resource) ? params.resource : [params.resource];
    for (const resource of requestedResources) {
      if (isMcpResource(resource) && resource !== getMcpResource()) {
        grant.addResourceScope(resource, OAUTH_SCOPE_NAMES.join(' '));
      }
    }
    const grantId = await runInTransactionAsync(async () => {
      const savedGrantId = await grant.save();
      await updateOauthGrantClientName({
        id: savedGrantId,
        client_name: sanitizeClientName(client.clientName),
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
