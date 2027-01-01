import { createHash, randomBytes } from 'node:crypto';
import type { IncomingMessage } from 'node:http';

import cookie from 'cookie';
import type { CookieOptions } from 'express';
import { z } from 'zod';

import { getCheckedSignedTokenData } from '@prairielearn/signed-token';

import { config } from './config.js';

const SANDBOX_AUTHORIZATION_COOKIE_NAMES = [
  'load_test_token',
  'pl2_access_as_administrator',
  'pl2_assessmentpw',
  'pl2_disable_auto_authn',
  'pl2_requested_course_instance_role',
  'pl2_requested_course_role',
  'pl2_requested_date',
  'pl2_requested_uid',
  'pl_test_date',
  'pl_test_mode',
  'pl_test_user',
] as const;

/**
 * Fields shared by every signed sandbox session cookie. Each kind of host extends this with its
 * own `purpose` literal and subject ID, so a cookie for one kind is never accepted by the other.
 */
export const SandboxSessionSchema = z.object({
  authorization_cookies: z.record(z.string(), z.string()),
  session_id: z.string().min(1),
  version: z.literal(1),
});
export type SandboxSession = z.infer<typeof SandboxSessionSchema>;

/** Captures the trusted page's cookies that may influence reauthorization on a sandbox host. */
export function getSandboxAuthorizationCookies(
  cookies: Record<string, unknown>,
): Record<string, string> {
  return Object.fromEntries(
    SANDBOX_AUTHORIZATION_COOKIE_NAMES.flatMap((name) => {
      const value = cookies[name];
      return typeof value === 'string' ? [[name, value]] : [];
    }),
  );
}

export function getSandboxSessionCookieMaxAgeMilliseconds(): number {
  return config.sessionStoreExpireSeconds * 1000;
}

export function getSandboxCookieOptions({ maxAge }: { maxAge: number }): CookieOptions {
  return {
    httpOnly: true,
    maxAge,
    partitioned: true,
    path: '/',
    sameSite: 'none',
    secure: true,
  };
}

export function readSandboxSessionCookie<T extends SandboxSession>(
  req: Pick<IncomingMessage, 'headers'>,
  cookieName: string,
  schema: z.ZodType<T>,
): T | null {
  const cookies = cookie.parse(req.headers.cookie ?? '');
  if (!Object.hasOwn(cookies, cookieName)) return null;

  const data = getCheckedSignedTokenData(cookies[cookieName], config.secretKey, {
    maxAge: getSandboxSessionCookieMaxAgeMilliseconds(),
  });
  return schema.safeParse(data).data ?? null;
}

export function hashSandboxBootstrapToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function createSandboxBootstrapToken(): { token: string; token_hash: string } {
  const token = randomBytes(32).toString('base64url');
  return { token, token_hash: hashSandboxBootstrapToken(token) };
}
