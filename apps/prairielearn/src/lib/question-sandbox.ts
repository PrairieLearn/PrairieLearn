import type { IncomingMessage } from 'node:http';

import { z } from 'zod';

import { generateSignedToken } from '@prairielearn/signed-token';
import { IdSchema } from '@prairielearn/zod';

import {
  consumeQuestionBootstrapToken,
  insertQuestionBootstrapToken,
} from '../models/question-bootstrap-token.js';

import { config } from './config.js';
import { idsEqual } from './id.js';
import { normalizeRedirectPath } from './redirect.js';
import { type SandboxFeatureLocals, areSandboxHostsEnabled } from './sandbox-hosts.js';
import {
  SandboxSessionSchema,
  createSandboxBootstrapToken,
  hashSandboxBootstrapToken,
  readSandboxSessionCookie,
} from './sandbox-session.js';

const QUESTION_SANDBOX_SESSION_COOKIE_PURPOSE = 'question-sandbox-session';

export const QUESTION_SANDBOX_SESSION_COOKIE_NAME = '__Host-pl_question_session';

const QuestionSandboxSessionSchema = SandboxSessionSchema.extend({
  purpose: z.literal(QUESTION_SANDBOX_SESSION_COOKIE_PURPOSE),
  variant_id: IdSchema,
});
type QuestionSandboxSession = z.infer<typeof QuestionSandboxSessionSchema>;

export function getQuestionSandboxOrigin({ variantId }: { variantId: string }): string {
  if (config.questionSandboxBaseDomain == null) {
    throw new Error('questionSandboxBaseDomain is not configured');
  }
  return `https://v${IdSchema.parse(variantId)}.${config.questionSandboxBaseDomain.toLowerCase()}`;
}

export async function areQuestionSpecificHostsEnabled(
  locals: SandboxFeatureLocals,
): Promise<boolean> {
  return await areSandboxHostsEnabled({
    hostMode: config.questionHostMode,
    featureName: 'question-hosting-update',
    locals,
  });
}

export function generateQuestionSandboxSessionCookie(
  session: Pick<QuestionSandboxSession, 'authorization_cookies' | 'session_id' | 'variant_id'>,
): string {
  return generateSignedToken(
    QuestionSandboxSessionSchema.parse({
      authorization_cookies: session.authorization_cookies,
      purpose: QUESTION_SANDBOX_SESSION_COOKIE_PURPOSE,
      session_id: session.session_id,
      variant_id: session.variant_id,
      version: 1,
    }),
    config.secretKey,
  );
}

/** Reads the session cookie for the variant that owns the request's host. */
export function getQuestionSandboxSession(
  req: Pick<IncomingMessage, 'headers'>,
  hostVariantId: string,
): QuestionSandboxSession | null {
  const session = readSandboxSessionCookie(
    req,
    QUESTION_SANDBOX_SESSION_COOKIE_NAME,
    QuestionSandboxSessionSchema,
  );
  if (session == null || !idsEqual(session.variant_id, hostVariantId)) return null;

  return session;
}

export async function generateQuestionSandboxBootstrapToken({
  variantId,
  sessionId,
  documentPath,
  authorizationCookies,
}: {
  variantId: string;
  sessionId: string;
  /** The root-relative path to open on the question host after bootstrapping. */
  documentPath: string;
  authorizationCookies: Record<string, string>;
}): Promise<string> {
  const document_path = normalizeRedirectPath(documentPath);
  if (document_path == null) throw new Error('documentPath must be a root-relative path');

  const { token, token_hash } = createSandboxBootstrapToken();
  await insertQuestionBootstrapToken({
    authorization_cookies: authorizationCookies,
    document_path,
    session_id: sessionId,
    token_hash,
    variant_id: IdSchema.parse(variantId),
  });
  return token;
}

export async function redeemQuestionSandboxBootstrapToken(token: string, variantId: string) {
  return await consumeQuestionBootstrapToken({
    token_hash: hashSandboxBootstrapToken(token),
    variant_id: IdSchema.parse(variantId),
  });
}
