import bodyParser from 'body-parser';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import asyncHandler from 'express-async-handler';
import { z } from 'zod';

import { HttpStatusError } from '@prairielearn/error';
import { html, unsafeHtml } from '@prairielearn/html';
import { loadExistingSession } from '@prairielearn/session';
import { parseRequestBody } from '@prairielearn/zod';

import { config } from '../lib/config.js';
import { getTrustedPrairieLearnOrigin } from '../lib/sandbox-hosts.js';
import type { SandboxSession } from '../lib/sandbox-session.js';
import type { PostgresSessionStore } from '../lib/session-store.js';
import { extendSessionExpirationIfNeeded } from '../lib/session.js';

const BootstrapBodySchema = z.object({ token: z.string().min(1).max(256) });

export const SANDBOX_RESPONSE_HEADERS = {
  // Until browsers ship the Public Suffix List entry for the sandbox domain, all sandbox
  // hosts are the same site. Origin-keyed agent clusters stop one host from relaxing
  // `document.domain` to script another and let the browser isolate each host in its
  // own process. Chrome already defaults to this; Firefox and Safari need the header.
  'Origin-Agent-Cluster': '?1',
  'X-Content-Type-Options': 'nosniff',
};

export function getSandboxFramingPolicy(): string {
  return `frame-ancestors 'self' ${getTrustedPrairieLearnOrigin()};`;
}

/** Embeds a value in an inline script without letting it close the script element. */
function serializeForScript(value: unknown): string {
  return JSON.stringify(value).replaceAll('<', '\\u003c');
}

// Matches the page the load balancer serves for sandbox-host paths that never reach
// PrairieLearn, so a sandbox host looks the same whichever one answers.
export function renderSandboxUnavailablePage({
  heading,
  message,
  script,
}: {
  heading: string;
  message: string;
  script?: string;
}): string {
  const prairieLearnOrigin = getTrustedPrairieLearnOrigin();
  return html`
    <!doctype html>
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <meta name="robots" content="noindex" />
        <title>${heading}</title>
        <style>
          body {
            margin: 0;
            min-height: 100vh;
            display: flex;
            align-items: center;
            justify-content: center;
            background: #f3f4f6;
            color: #1f2937;
            font:
              16px/1.5 system-ui,
              -apple-system,
              'Segoe UI',
              Roboto,
              sans-serif;
          }
          main {
            box-sizing: border-box;
            max-width: 28rem;
            margin: 1rem;
            padding: 2rem;
            background: #fff;
            border-radius: 0.5rem;
            box-shadow: 0 1px 3px rgba(0, 0, 0, 0.15);
          }
          h1 {
            margin: 0 0 0.5rem;
            font-size: 1.5rem;
          }
          a {
            color: #1d4ed8;
          }
          footer {
            margin-top: 1.5rem;
            font-size: 0.875rem;
          }
        </style>
      </head>
      <body>
        <main>
          <h1>${heading}</h1>
          <p>${message}</p>
          <p><a href="${prairieLearnOrigin}">Go to PrairieLearn</a></p>
          <footer><a href="https://www.prairielearn.com/abuse">Report abuse</a></footer>
        </main>
        ${script ? unsafeHtml(`<script>${script}</script>`) : ''}
      </body>
    </html>
  `.toString();
}

/** Renders the unavailable page and tells the trusted parent page that access must be renewed. */
export function renderSandboxAuthorizationExpiredPage({
  heading,
  message,
  messageType,
}: {
  heading: string;
  message: string;
  messageType: string;
}): string {
  return renderSandboxUnavailablePage({
    heading,
    message,
    script: `window.parent.postMessage(${serializeForScript({ type: messageType })}, ${serializeForScript(getTrustedPrairieLearnOrigin())});`,
  });
}

/**
 * Loads the PrairieLearn session that a sandbox cookie refers to. Returns `false` if that session
 * no longer exists.
 */
export async function loadSandboxSession(
  req: Request,
  sandboxSession: SandboxSession,
  sessionStore: PostgresSessionStore,
): Promise<boolean> {
  const session = await loadExistingSession(
    sandboxSession.session_id,
    req,
    sessionStore,
    config.sessionStoreExpireSeconds * 1000,
  );
  if (session == null) return false;

  if (extendSessionExpirationIfNeeded(session)) {
    await sessionStore.set(session.id, session, session.getExpirationDate());
  }

  req.session = session;
  // Only the trusted page's snapshot may influence reauthorization, not cookies set by
  // untrusted content on the sandbox host.
  req.cookies = { ...sandboxSession.authorization_cookies };
  return true;
}

/**
 * `authn` passes OPTIONS requests and paths that look like `/pl/api/` or `/pl/webhooks/` through
 * without a user. Fail closed here instead of relying on the authorization middleware crashing
 * without one.
 */
export function requireSandboxUser(_req: Request, res: Response, next: NextFunction) {
  if (!res.locals.authn_user) {
    next(new HttpStatusError(401, 'Sandbox authorization expired'));
    return;
  }
  next();
}

/**
 * Handles `POST /bootstrap`, which exchanges a single-use token from the trusted page for cookies
 * on the sandbox host. `redeem` sets those cookies and returns the path to open, or returns `null`
 * if the token isn't valid for this host.
 */
export function makeSandboxBootstrapHandlers({
  title,
  redeem,
  sendAuthorizationExpired,
}: {
  title: string;
  redeem: (token: string, res: Response) => Promise<string | null>;
  sendAuthorizationExpired: (res: Response) => void;
}): RequestHandler[] {
  return [
    (req, res, next) => {
      if (req.headers.origin !== getTrustedPrairieLearnOrigin()) {
        res.sendStatus(403);
        return;
      }
      next();
    },
    bodyParser.urlencoded({ extended: false, limit: '8kb' }),
    asyncHandler(async (req, res) => {
      const { token } = parseRequestBody(req, BootstrapBodySchema);
      const destination = await redeem(token, res);
      if (destination == null) {
        sendAuthorizationExpired(res);
        return;
      }

      // Loading a document here makes the next navigation originate from the sandbox host.
      // An HTTP redirect retains the cross-site request chain and would require an exception
      // that unrelated cross-site navigations could also use.
      res.type('html').send(
        html`
          <!doctype html>
          <html lang="en">
            <head>
              <meta charset="utf-8" />
              <title>${title}</title>
            </head>
            <body>
              ${unsafeHtml(
                `<script>window.location.replace(${serializeForScript(destination)});</script>`,
              )}
            </body>
          </html>
        `.toString(),
      );
    }),
  ];
}
