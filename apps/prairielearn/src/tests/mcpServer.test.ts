import * as crypto from 'node:crypto';
import * as path from 'node:path';

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { SkillsClient } from '@modelcontextprotocol/client/ext/skills';
import * as cheerio from 'cheerio';
import { execa } from 'execa';
import fetchCookie from 'fetch-cookie';
import fs from 'fs-extra';
import { errors } from 'oidc-provider';
import { type MockInstance, afterAll, assert, beforeAll, describe, expect, test, vi } from 'vitest';

import { execute, loadSqlEquiv, queryScalar } from '@prairielearn/postgres';
import * as publicFetchModule from '@prairielearn/public-fetch';
import { IdSchema } from '@prairielearn/zod';

import { COURSE_AGENT_ACTIONS } from '../ee/lib/course-agent/actions/index.js';
import { OauthRecordAdapter } from '../ee/mcp/oauth/adapter.js';
import { OAUTH_SCOPE_NAMES } from '../ee/mcp/oauth/config.js';
import { selectOptionalOauthRecord } from '../ee/models/oauth-record.js';
import { config } from '../lib/config.js';
import { selectCourseInstanceByShortName } from '../models/course-instances.js';
import {
  deleteCoursePermissions,
  insertCourseInstancePermissions,
  insertCoursePermissionsByUserUid,
  updateCoursePermissionsRole,
} from '../models/course-permissions.js';
import { selectCourseById } from '../models/course.js';

import {
  type CourseRepoFixture,
  createCourseRepoFixture,
  updateCourseRepository,
} from './helperCourse.js';
import * as helperServer from './helperServer.js';
import * as syncUtil from './sync/util.js';
import { getOrCreateUser, withUser } from './utils/auth.js';

const sql = loadSqlEquiv(import.meta.url);

function hash(value: string) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

async function refresh(client_id: string, refresh_token: string) {
  return await fetch(`${siteUrl}/pl/oauth/token`, {
    method: 'POST',
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token, client_id }),
  });
}

// Nothing listens here: the tests read the redirect instead of following it.
const LOCAL_REDIRECT_URI = 'http://127.0.0.1:9/callback';
const WEB_REDIRECT_URI = 'https://web-agent.example/callback';

const AGENT_CLIENT_ID = 'https://agent.example/client.json';
const WEB_AGENT_CLIENT_ID = 'https://web-agent.example/client.json';
const INSECURE_WEB_CLIENT_ID = 'https://insecure-web.example/client.json';
const STALE_SCOPE_CLIENT_ID = 'https://stale-scope.example/client.json';

const CIMD_DOCUMENTS: Record<string, Record<string, unknown>> = {
  [AGENT_CLIENT_ID]: {
    client_id: AGENT_CLIENT_ID,
    client_name: 'Test agent\u0007',
    redirect_uris: [LOCAL_REDIRECT_URI],
    token_endpoint_auth_method: 'none',
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
  },
  [WEB_AGENT_CLIENT_ID]: {
    client_id: WEB_AGENT_CLIENT_ID,
    client_name: 'Web agent',
    application_type: 'web',
    redirect_uris: [WEB_REDIRECT_URI],
    token_endpoint_auth_method: 'none',
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
  },
  [INSECURE_WEB_CLIENT_ID]: {
    client_id: INSECURE_WEB_CLIENT_ID,
    client_name: 'Insecure web agent',
    application_type: 'web',
    redirect_uris: ['http://insecure-web.example/callback'],
    token_endpoint_auth_method: 'none',
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
  },
  [STALE_SCOPE_CLIENT_ID]: {
    client_id: STALE_SCOPE_CLIENT_ID,
    client_name: 'Stale scope agent',
    redirect_uris: [LOCAL_REDIRECT_URI],
    token_endpoint_auth_method: 'none',
    scope: 'stale:scope',
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
  },
};

const siteUrl = `http://localhost:${config.serverPort}`;

function newBrowser(jar?: InstanceType<typeof fetchCookie.toughCookie.CookieJar>) {
  return fetchCookie(fetch, jar);
}
type Browser = ReturnType<typeof newBrowser>;

/**
 * Connects an agent via CIMD: the server fetches its metadata document from `clientId`, the
 * signed-in user approves it in a browser (`browser` keeps that browser's cookies), and the
 * agent exchanges the code for tokens.
 */
async function connect({
  browser = newBrowser(),
  clientId = AGENT_CLIENT_ID,
  redirectUri = LOCAL_REDIRECT_URI,
  resource = `${siteUrl}/pl/mcp`,
  scope = 'skills:read',
}: {
  browser?: Browser;
  clientId?: string;
  redirectUri?: string;
  resource?: string;
  scope?: string;
} = {}) {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const approvalPage = await browser(
    `${siteUrl}/pl/oauth/authorize?${new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: redirectUri,
      code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
      scope,
      resource,
    })}`,
  );
  assert.equal(approvalPage.status, 200);
  const $ = cheerio.load(await approvalPage.text());
  const approval = await browser(approvalPage.url, {
    method: 'POST',
    redirect: 'manual',
    body: new URLSearchParams({
      __csrf_token: $('input[name="__csrf_token"]').val() as string,
      __action: 'approve',
    }),
  });
  let resumed = await browser(approval.headers.get('location')!, { redirect: 'manual' });
  if (resumed.status === 200) {
    // The authorization server's own session held another user, so it ends that session first,
    // with a form that a browser submits by itself.
    const form = cheerio.load(await resumed.text())('form');
    const ended = await browser(form.attr('action')!, {
      method: 'POST',
      redirect: 'manual',
      body: new URLSearchParams(form.serializeArray().map(({ name, value }) => [name, value])),
    });
    resumed = await browser(ended.headers.get('location')!, { redirect: 'manual' });
  }
  const code = new URL(resumed.headers.get('location')!).searchParams.get('code')!;

  const tokens = await fetch(`${siteUrl}/pl/oauth/token`, {
    method: 'POST',
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      client_id: clientId,
      redirect_uri: redirectUri,
      code_verifier: verifier,
    }),
  });
  assert.equal(tokens.status, 200);
  return {
    client_id: clientId,
    approvalPageText: $('.card').text(),
    approvalAlertText: $('.alert-warning').text(),
    tokens: (await tokens.json()) as { access_token: string; refresh_token: string },
  };
}

async function withMcpClient<T>(accessToken: string, run: (client: Client) => Promise<T>) {
  const client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${siteUrl}/pl/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${accessToken}` } },
    }),
  );
  try {
    return await run(client);
  } finally {
    await client.close();
  }
}

async function callTool(accessToken: string, name: string, args: Record<string, unknown>) {
  return await withMcpClient(accessToken, async (client) => {
    const result = await client.callTool({ name, arguments: args });
    return {
      isError: result.isError === true,
      text: (result.content as { text: string }[]).map((part) => part.text).join('\n'),
    };
  });
}

async function mcpStatus(accessToken: string) {
  const res = await fetch(`${siteUrl}/pl/mcp`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  return res.status;
}

const cimdState = {
  capturedUserAgent: null as string | null,
  fetchCount: 0,
};

describe('MCP server', { timeout: 60_000, concurrent: false }, function () {
  const originalConfig = {
    isEnterprise: config.isEnterprise,
    features: config.features,
  };
  let publicFetchSpy: MockInstance<typeof publicFetchModule.publicFetch> | undefined;

  beforeAll(async () => {
    cimdState.capturedUserAgent = null;
    cimdState.fetchCount = 0;

    // Spy on the live module binding rather than using vi.mock so this works under `isolate: false`
    // even when an earlier test in the same Vitest worker has already imported `@prairielearn/public-fetch`.
    const originalPublicFetch = publicFetchModule.publicFetch;
    publicFetchSpy = vi
      .spyOn(publicFetchModule, 'publicFetch')
      .mockImplementation(async (input, init) => {
        const url = typeof input === 'string' ? input : 'url' in input ? input.url : input.href;
        if (Object.hasOwn(CIMD_DOCUMENTS, url)) {
          cimdState.fetchCount++;
          cimdState.capturedUserAgent = Array.isArray(init?.headers)
            ? (init.headers.find(([key]) => key.toLowerCase() === 'user-agent')?.[1] ?? null)
            : null;
          return new Response(JSON.stringify(CIMD_DOCUMENTS[url]), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }) as unknown as Awaited<ReturnType<typeof publicFetchModule.publicFetch>>;
        }
        return await originalPublicFetch(input, init);
      });

    // Enterprise routes must be mounted before starting the test server.
    Object.assign(config, {
      isEnterprise: true,
      features: { ...config.features, 'mcp-server': true },
    });
    await helperServer.before()();
  });

  afterAll(helperServer.after);
  afterAll(() => {
    publicFetchSpy?.mockRestore();
    Object.assign(config, originalConfig);
  });

  test('a request without a token is told where to sign in with CIMD discovery', async function () {
    const res = await fetch(`${siteUrl}/pl/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{invalid json',
    });
    assert.equal(res.status, 401);
    assert.isNull(res.headers.get('access-control-allow-origin'));
    assert.isNull(res.headers.get('set-cookie'));
    assert.include(
      res.headers.get('www-authenticate'),
      `resource_metadata="${siteUrl}/.well-known/oauth-protected-resource/pl/mcp"`,
    );

    for (const mcpPath of ['/pl/mcp', '/PL/mcp']) {
      const crossOrigin = await fetch(`${siteUrl}${mcpPath}`, {
        method: 'POST',
        headers: { Origin: 'https://evil.example', 'Content-Type': 'application/json' },
      });
      assert.equal(crossOrigin.status, 403);
      assert.isNull(crossOrigin.headers.get('access-control-allow-origin'));
    }

    const resource = await fetch(`${siteUrl}/.well-known/oauth-protected-resource/pl/mcp`);
    const issuer = `${siteUrl}/pl/oauth`;
    const resourceMetadata = await resource.json();
    assert.deepEqual(resourceMetadata.authorization_servers, [issuer]);
    assert.sameMembers(resourceMetadata.scopes_supported, [
      'skills:read',
      'course:sync',
      'course_data:read',
      'course_data:write',
    ]);

    // The address RFC 8414 gives for an issuer with a path, which is not where the library is.
    const server = await fetch(`${siteUrl}/.well-known/oauth-authorization-server/pl/oauth`);
    assert.equal(server.headers.get('access-control-allow-origin'), '*');
    const metadata = await server.json();
    assert.equal(metadata.issuer, issuer);
    assert.equal(metadata.token_endpoint, `${issuer}/token`);
    assert.isUndefined(metadata.registration_endpoint);
    assert.isUndefined(metadata.end_session_endpoint);
    assert.isTrue(metadata.client_id_metadata_document_supported);
    assert.deepEqual(metadata.token_endpoint_auth_methods_supported, ['none']);

    // Token requests must reject cross-origin requests and OPTIONS preflights cleanly.
    const tokenCrossOrigin = await fetch(`${issuer}/token`, {
      method: 'POST',
      headers: { Origin: 'https://evil.example' },
    });
    assert.equal(tokenCrossOrigin.status, 403);
    assert.isNull(tokenCrossOrigin.headers.get('access-control-allow-origin'));

    const tokenOptions = await fetch(`${issuer}/token`, { method: 'OPTIONS' });
    assert.equal(tokenOptions.status, 405);
    const tokenOptionsCrossOrigin = await fetch(`${issuer}/token`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://evil.example' },
    });
    assert.equal(tokenOptionsCrossOrigin.status, 403);

    const register = await fetch(`${issuer}/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ redirect_uris: [LOCAL_REDIRECT_URI] }),
    });
    assert.equal(register.status, 404);

    // Unmatched /.well-known and /pl/mcp subpaths must not crash session-dependent authn with 500.
    assert.equal((await fetch(`${siteUrl}/.well-known/security.txt`)).status, 404);
    assert.equal((await fetch(`${siteUrl}/pl/mcp/unknown`)).status, 404);
  });

  test('an agent the user approves via CIMD can read the skills', async function () {
    const { approvalPageText, approvalAlertText, tokens } = await connect({
      resource: `${siteUrl}/pl/mcp/`,
    });
    assert.include(cimdState.capturedUserAgent, 'PrairieLearn-OAuth/');
    assert.include(approvalPageText, 'Connect Test agent to PrairieLearn');
    assert.notInclude(approvalPageText, '\u0007');
    assert.include(approvalPageText, 'an app on this computer (127.0.0.1)');
    assert.include(approvalPageText, 'App details from agent.example');
    assert.equal(approvalAlertText, '');
    // Without a refresh token the user would have to approve again every hour.
    assert.isString(tokens.refresh_token);

    await withMcpClient(tokens.access_token, async (client) => {
      const { tools } = await client.listTools();
      assert.sameMembers(
        tools.map((tool) => tool.name),
        ['get_skill', 'migrate_assessment_allow_access'],
      );

      const result = await client.callTool({
        name: 'get_skill',
        arguments: { name: 'prairielearn-questions' },
      });
      assert.include((result.content as { text: string }[])[0].text, '# PrairieLearn questions');

      const migrated = await client.callTool({
        name: 'migrate_assessment_allow_access',
        arguments: {
          allowAccess: [{ credit: 100, startDate: '2026-01-15T00:00:00' }],
          fallbackReleaseDate: '2026-01-12T00:00:00',
        },
      });
      assert.isFalse(migrated.isError);
      assert.include((migrated.content as { text: string }[])[0].text, 'accessControl');

      // The skills extension serves the same skill; the client checks the file against its digest.
      const skills = new SkillsClient(client);
      const { skills: entries } = await skills.list();
      const entry = entries.find((skill) => skill.frontmatter.name === 'prairielearn-questions')!;
      assert.isTrue((await skills.read(entry)).verified);

      // An agent told that the lists can change holds a request open to listen for changes.
      const capabilities = client.getServerCapabilities()!;
      assert.isFalse(capabilities.tools?.listChanged);
      assert.isFalse(capabilities.resources?.listChanged);
    });
  });

  test('clients with non-loopback http redirect URIs are rejected', async function () {
    const verifier = crypto.randomBytes(32).toString('base64url');
    const res = await fetch(
      `${siteUrl}/pl/oauth/authorize?${new URLSearchParams({
        response_type: 'code',
        client_id: INSECURE_WEB_CLIENT_ID,
        redirect_uri: 'http://insecure-web.example/callback',
        code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'),
        code_challenge_method: 'S256',
        scope: 'skills:read',
        resource: `${siteUrl}/pl/mcp`,
      })}`,
    );
    assert.equal(res.status, 400);
  });

  test('authorize refuses access without fetching CIMD when mcp-server is off', async function () {
    const fetchesBefore = cimdState.fetchCount;
    const { features } = config;
    config.features = { ...features, 'mcp-server': false };
    try {
      const verifier = crypto.randomBytes(32).toString('base64url');
      const res = await fetch(
        `${siteUrl}/pl/oauth/authorize?${new URLSearchParams({
          response_type: 'code',
          client_id: AGENT_CLIENT_ID,
          redirect_uri: LOCAL_REDIRECT_URI,
          code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'),
          code_challenge_method: 'S256',
          scope: 'skills:read',
          resource: `${siteUrl}/pl/mcp`,
        })}`,
      );
      assert.equal(res.status, 403);
      assert.equal(cimdState.fetchCount, fetchesBefore);
    } finally {
      config.features = features;
    }
  });

  test('website clients always show the approval warning in the same session', async function () {
    const browser = fetchCookie(fetch);
    const first = await connect({
      browser,
      clientId: WEB_AGENT_CLIENT_ID,
      redirectUri: WEB_REDIRECT_URI,
    });
    assert.include(first.approvalAlertText, "This agent's access will go to web-agent.example.");
    assert.include(first.approvalAlertText, 'App details come from web-agent.example.');

    // A second authorize request in the same session still routes through approval and
    // keeps earlier connections active so multiple devices can stay connected.
    const second = await connect({
      browser,
      clientId: WEB_AGENT_CLIENT_ID,
      redirectUri: WEB_REDIRECT_URI,
    });
    assert.include(second.approvalAlertText, "This agent's access will go to web-agent.example.");
    assert.notEqual(await mcpStatus(first.tokens.access_token), 401);
    assert.notEqual(await mcpStatus(second.tokens.access_token), 401);

    const settings = await fetch(`${siteUrl}/pl/settings`);
    const $ = cheerio.load(await settings.text());
    assert.equal($('.list-group-item:contains("Web agent (web-agent.example)")').length, 2);
  });

  test('an agent requesting openid alongside MCP scopes completes approval', async function () {
    const { tokens } = await connect({ scope: 'openid skills:read' });
    assert.notEqual(await mcpStatus(tokens.access_token), 401);
  });

  test('client metadata scope values are stripped before validation', async function () {
    const { tokens } = await connect({ clientId: STALE_SCOPE_CLIENT_ID });
    assert.notEqual(await mcpStatus(tokens.access_token), 401);
  });

  test('tokens are stored only as hashes and no Client row is persisted', async function () {
    const { client_id, tokens } = await connect();
    assert.isNull(await selectOptionalOauthRecord({ model: 'Client', id: client_id }));
    for (const [model, token] of [
      ['AccessToken', tokens.access_token],
      ['RefreshToken', tokens.refresh_token],
    ]) {
      assert.isNull(await selectOptionalOauthRecord({ model, id: token }));
      const record = await selectOptionalOauthRecord({ model, id: hash(token) });
      assert.notInclude(JSON.stringify(record!.payload), token);
    }
  });

  test('the user who approves is the one signed in to PrairieLearn', async function () {
    // One browser, in which a second user signs in to PrairieLearn after the first has approved
    // an agent: it still holds the authorization server's own session cookies, which must not
    // carry the first user over.
    const firstJar = new fetchCookie.toughCookie.CookieJar();
    await connect({ browser: newBrowser(firstJar) });
    const secondJar = new fetchCookie.toughCookie.CookieJar();
    for (const cookie of await firstJar.getCookies(`${siteUrl}/pl/oauth/authorize`)) {
      if (cookie.key.startsWith('_session')) await secondJar.setCookie(cookie, siteUrl);
    }
    const browser = newBrowser(secondJar);
    const other = { uid: 'other@example.com', name: 'Other User', uin: '000000002' };
    const otherUser = await getOrCreateUser(other);
    const { approvalPageText, tokens } = await withUser(
      other,
      async () => await connect({ browser }),
    );
    assert.include(approvalPageText, 'Other User');

    const record = await selectOptionalOauthRecord({
      model: 'AccessToken',
      id: hash(tokens.access_token),
    });
    assert.equal(record!.user_id, otherUser.id);
  });

  test('the settings page lists a connected agent with host and can disconnect it', async function () {
    const { tokens } = await connect();
    const settings = await fetch(`${siteUrl}/pl/settings`);
    const htmlText = await settings.text();
    const $ = cheerio.load(htmlText);
    assert.include($('.list-group-item').text(), 'Test agent (agent.example)');

    const record = await selectOptionalOauthRecord({
      model: 'AccessToken',
      id: hash(tokens.access_token),
    });
    const disconnect = await fetch(`${siteUrl}/pl/settings`, {
      method: 'POST',
      body: new URLSearchParams({
        __action: 'agent_disconnect',
        __csrf_token: $('span[id=test_csrf_token]').text(),
        oauth_grant_id: record!.grant_id!,
      }),
    });
    assert.equal(disconnect.status, 200);
    assert.equal(await mcpStatus(tokens.access_token), 401);
  });

  test('revoking an access token removes the grant and ends access', async function () {
    const { client_id, tokens } = await connect();
    const tokenRecord = await selectOptionalOauthRecord({
      model: 'AccessToken',
      id: hash(tokens.access_token),
    });
    const grantId = tokenRecord!.grant_id!;

    const revoked = await fetch(`${siteUrl}/pl/oauth/revoke`, {
      method: 'POST',
      body: new URLSearchParams({ token: tokens.access_token, client_id }),
    });
    assert.equal(revoked.status, 200);
    assert.isNull(await selectOptionalOauthRecord({ model: 'Grant', id: grantId }));
    assert.equal(await mcpStatus(tokens.access_token), 401);
  });

  test('turning the feature off ends existing connections', async function () {
    const { tokens } = await connect();
    const { features } = config;
    config.features = { ...features, 'mcp-server': false };
    try {
      assert.equal(await mcpStatus(tokens.access_token), 401);
    } finally {
      config.features = features;
    }
  });

  test('a refresh token replaced moments ago works without forking the chain', async function () {
    const { client_id, tokens } = await connect();
    const first = await refresh(client_id, tokens.refresh_token);
    assert.equal(first.status, 200);
    const { refresh_token: supersededRefresh } = await first.json();

    // As when a client drops the first response and retries with the same token.
    const again = await refresh(client_id, tokens.refresh_token);
    assert.equal(again.status, 200);
    const { access_token: winnerAccess, refresh_token: winnerRefresh } = await again.json();
    assert.notEqual(await mcpStatus(winnerAccess), 401);

    // Only the latest issued token survives; the superseded token is invalid without revoking.
    const forked = await refresh(client_id, supersededRefresh);
    assert.equal(forked.status, 400);
    assert.equal((await forked.json()).error, 'invalid_grant');

    const winnerNext = await refresh(client_id, winnerRefresh);
    assert.equal(winnerNext.status, 200);
  });

  test('using the new refresh token ends the previous token grace window immediately', async function () {
    const { client_id, tokens } = await connect();
    const second = await refresh(client_id, tokens.refresh_token);
    assert.equal(second.status, 200);
    const { refresh_token: rt2 } = await second.json();

    const third = await refresh(client_id, rt2);
    assert.equal(third.status, 200);
    const { access_token: at3, refresh_token: rt3 } = await third.json();

    // Once the client proves it received RT2 by using it, replaying RT1 revokes the grant immediately.
    const replayed = await refresh(client_id, tokens.refresh_token);
    assert.equal(replayed.status, 400);
    assert.equal((await replayed.json()).error, 'invalid_grant');
    assert.equal(await mcpStatus(at3), 401);

    const afterRevoke = await refresh(client_id, rt3);
    assert.equal(afterRevoke.status, 400);
    assert.equal((await afterRevoke.json()).error, 'invalid_grant');
  });

  test('a refresh token reused after the grace period ends the connection', async function () {
    const { client_id, tokens } = await connect();
    const renewed = await refresh(client_id, tokens.refresh_token);
    const { access_token } = await renewed.json();
    await execute(sql.age_consumed_record, {
      model: 'RefreshToken',
      id: hash(tokens.refresh_token),
    });

    const reused = await refresh(client_id, tokens.refresh_token);
    assert.equal(reused.status, 400);
    assert.equal((await reused.json()).error, 'invalid_grant');
    assert.equal(await mcpStatus(access_token), 401);
  });

  test('an authorization code used twice at once ends the connection', async function () {
    const { tokens } = await connect();
    const record = await selectOptionalOauthRecord({
      model: 'AccessToken',
      id: hash(tokens.access_token),
    });
    // Two exchanges at once both pass the library's own check, so the second reaches the adapter.
    const adapter = new OauthRecordAdapter('AuthorizationCode');
    await adapter.upsert('code', { grantId: record!.grant_id! }, 60);
    await adapter.consume('code');
    await expect(adapter.consume('code')).rejects.toThrow(errors.InvalidGrant);
    assert.equal(await mcpStatus(tokens.access_token), 401);
  });

  test('an agent is offered only the tools the user allowed', async function () {
    const { approvalPageText, tokens } = await connect({ scope: 'course:sync' });
    assert.include(approvalPageText, 'Sync courses you can edit');
    assert.notInclude(approvalPageText, "Read PrairieLearn's guides");
    const tools = await withMcpClient(
      tokens.access_token,
      async (client) => (await client.listTools()).tools,
    );
    assert.sameMembers(
      tools.map((tool) => tool.name),
      ['list_courses', 'sync_course'],
    );
  });

  test('an authorization request with no supported scopes is rejected', async function () {
    const browser = fetchCookie(fetch);
    const authorize = await browser(
      `${siteUrl}/pl/oauth/authorize?${new URLSearchParams({
        client_id: AGENT_CLIENT_ID,
        redirect_uri: LOCAL_REDIRECT_URI,
        response_type: 'code',
        scope: 'unknown:scope',
        resource: `${siteUrl}/pl/mcp`,
        code_challenge: crypto.createHash('sha256').update('verifier').digest('base64url'),
        code_challenge_method: 'S256',
      })}`,
      { redirect: 'manual' },
    );
    assert.equal(authorize.status, 303);
    const approval = await browser(new URL(authorize.headers.get('location')!, siteUrl), {
      redirect: 'manual',
    });
    assert.equal(approval.status, 303);
    const resumed = await browser(new URL(approval.headers.get('location')!, siteUrl), {
      redirect: 'manual',
    });
    assert.equal(resumed.status, 303);
    const callback = new URL(resumed.headers.get('location')!);
    assert.equal(callback.searchParams.get('error'), 'invalid_scope');
  });

  describe('sync_course', function () {
    let fixture: CourseRepoFixture;
    let courseId: string;

    beforeAll(async () => {
      const courseData = syncUtil.getCourseData();
      for (const shortName of ['Fa18', 'Sp19', 'Sp20']) {
        const instance = structuredClone(courseData.courseInstances[syncUtil.COURSE_INSTANCE_ID]);
        instance.courseInstance.uuid = crypto.randomUUID();
        instance.assessments = {};
        courseData.courseInstances[shortName] = instance;
      }
      fixture = await createCourseRepoFixture({
        populateOrigin: (dir) => syncUtil.writeCourseToDirectory(courseData, dir),
      });
      courseId = (await syncUtil.syncCourseData(fixture.courseLiveDir)).courseId;
      await updateCourseRepository({ courseId, repository: fixture.courseOriginDir });
    });

    test("pulls and syncs what was pushed, with the user's own access", async function () {
      const { tokens } = await connect({ scope: 'course:sync' });
      const sync = () => callTool(tokens.access_token, 'sync_course', { course_id: courseId });
      // The development user is an administrator, which must not count for an agent.
      const beforeCourses = JSON.parse(
        (await callTool(tokens.access_token, 'list_courses', {})).text,
      ) as { courses: { course_id: string }[] };
      assert.isUndefined(beforeCourses.courses.find((course) => course.course_id === courseId));
      assert.include((await sync()).text, 'does not have access');

      const user = await insertCoursePermissionsByUserUid({
        course_id: courseId,
        uid: config.authUid!,
        course_role: 'Viewer',
        authn_user_id: '1',
      });
      await insertCoursePermissionsByUserUid({
        course_id: '1',
        uid: config.authUid!,
        course_role: 'Previewer',
        authn_user_id: '1',
      });
      // The user has no student data role in Sp20.
      for (const [course_id, shortName, course_instance_role] of [
        [courseId, 'Fa18', 'Student Data Editor'],
        [courseId, 'Fa19', 'Student Data Editor'],
        [courseId, 'Sp19', 'Student Data Viewer'],
        ['1', 'Sp15', 'Student Data Viewer'],
      ] as const) {
        const instance = await selectCourseInstanceByShortName({
          course: await selectCourseById(course_id),
          shortName,
        });
        await insertCourseInstancePermissions({
          course_id,
          course_instance_id: instance.id,
          user_id: user.id,
          course_instance_role,
          authn_user_id: '1',
        });
        if (shortName === 'Fa18') {
          await execute(sql.soft_delete_course_instance, { course_instance_id: instance.id });
        }
      }
      const listed = await callTool(tokens.access_token, 'list_courses', {});
      assert.isFalse(listed.isError);
      const { courses } = JSON.parse(listed.text) as {
        courses: {
          course_id: string;
          short_name: string;
          course_role: string;
          student_data_editor: string[];
          student_data_viewer: string[];
          repository: string | null;
        }[];
      };
      const listedCourse = courses.find((course) => course.course_id === courseId);
      assert.deepInclude(listedCourse, {
        course_role: 'Viewer',
        student_data_editor: ['Fa19'],
        student_data_viewer: ['Sp19'],
      });
      assert.deepInclude(
        courses.find((course) => course.course_id === '1'),
        { course_role: 'Previewer', student_data_editor: [], student_data_viewer: ['Sp15'] },
      );
      await deleteCoursePermissions({ course_id: '1', user_id: user.id, authn_user_id: '1' });

      const byRepo = JSON.parse(
        (
          await callTool(tokens.access_token, 'list_courses', {
            query: fixture.courseOriginDir,
          })
        ).text,
      ) as { courses: { course_id: string }[] };
      assert.deepEqual(
        byRepo.courses.map((course) => course.course_id),
        [courseId],
      );
      const byName = JSON.parse(
        (
          await callTool(tokens.access_token, 'list_courses', {
            query: listedCourse!.short_name,
          })
        ).text,
      ) as { courses: { course_id: string }[] };
      assert.include(
        byName.courses.map((course) => course.course_id),
        courseId,
      );
      assert.deepEqual(
        (
          JSON.parse(
            (
              await callTool(tokens.access_token, 'list_courses', {
                query: 'https://github.com/example/no-such-course.git',
              })
            ).text,
          ) as { courses: unknown[] }
        ).courses,
        [],
      );
      assert.include((await sync()).text, 'needs Editor');

      await updateCoursePermissionsRole({
        course_id: courseId,
        user_id: user.id,
        course_role: 'Editor',
        authn_user_id: '1',
      });
      const infoCourse = path.join(fixture.courseDevDir, 'infoCourse.json');
      await fs.writeJson(infoCourse, { ...(await fs.readJson(infoCourse)), title: 'Pushed title' });
      await execa('git', ['commit', '-am', 'Change the title'], { cwd: fixture.courseDevDir });
      await execa('git', ['push'], { cwd: fixture.courseDevDir });

      const synced = await sync();
      assert.include(synced.text, 'The sync succeeded.');
      assert.include(synced.text, `${siteUrl}/pl/course/${courseId}/jobSequence/`);
      assert.notInclude(synced.text, '/pl/oauth/pl/course/');
      assert.isFalse(synced.isError);
      assert.equal((await selectCourseById(courseId)).title, 'Pushed title');
    });
  });

  test("course data is read with the user's own access", async function () {
    const { tokens } = await connect({ scope: 'course_data:read' });
    const tools = await withMcpClient(
      tokens.access_token,
      async (client) => (await client.listTools()).tools,
    );
    assert.sameMembers(
      tools.map((tool) => tool.name),
      ['list_courses', 'list_course_datasets', 'get_course_data'],
    );
    const call = (name: string, args: Record<string, unknown>) =>
      callTool(tokens.access_token, name, args);
    const questions = { course_id: '1', dataset: 'questions', select: ['qid'], limit: 2 };
    assert.include((await call('get_course_data', questions)).text, 'does not have access');

    await insertCoursePermissionsByUserUid({
      course_id: '1',
      uid: config.authUid!,
      course_role: 'Owner',
      authn_user_id: '1',
    });
    const catalog = await call('list_course_datasets', {});
    assert.include(catalog.text, '\nquestions: ');
    assert.match(
      catalog.text,
      /submissions: .*Requires Student Data Viewer or Student Data Editor in/,
    );

    assert.include(catalog.text, '\n  assessment_short_name (');
    assert.include(catalog.text, '\ngroups: ');
    assert.include(catalog.text, '\n  group_id (');

    const shortName = 'exam1-automaticTestSuite';
    const assessments = await call('get_course_data', {
      course_id: '1',
      dataset: 'assessments',
      select: ['short_name'],
      filters: [
        { column: 'course_instance_short_name', op: 'eq', value: 'Sp15' },
        { column: 'short_name', op: 'eq', value: shortName },
      ],
      order: [{ column: 'short_name', direction: 'asc' }],
    });
    assert.isFalse(assessments.isError, assessments.text);
    assert.deepEqual(JSON.parse(assessments.text.split('\n').at(-1)!), { short_name: shortName });

    const groupAssessments = await call('get_course_data', {
      course_id: '1',
      dataset: 'assessments',
      select: ['group_work'],
      filters: [
        { column: 'course_instance_short_name', op: 'eq', value: 'Sp15' },
        { column: 'group_work', op: 'eq', value: true },
      ],
      limit: 1,
    });
    assert.isFalse(groupAssessments.isError, groupAssessments.text);
    assert.deepEqual(JSON.parse(groupAssessments.text.split('\n').at(-1)!), { group_work: true });

    const rows = await call('get_course_data', questions);
    assert.isFalse(rows.isError, rows.text);
    const [summary, ...lines] = rows.text.split('\n');
    assert.include(summary, 'The limit was 2');
    assert.lengthOf(lines, 2);
    assert.property(JSON.parse(lines[0]), 'qid');

    // The agent is told what went wrong, so it can correct the request.
    const unknownColumn = await call('get_course_data', { ...questions, select: ['name'] });
    assert.isTrue(unknownColumn.isError);
    assert.include(unknownColumn.text, 'select');
  });

  test("course write tools run with the user's own access and expose MCP annotations", async function () {
    const issueId = await queryScalar(sql.insert_open_issue, { course_id: '1' }, IdSchema);
    const staff = await getOrCreateUser({
      uid: 'mcp-action-staff@example.com',
      name: 'Action Staff',
      uin: 'mcp-action-staff',
      email: 'mcp-action-staff@example.com',
    });

    const { tokens } = await withUser(staff, () => connect({ scope: 'course_data:write' }));
    const tools = await withMcpClient(
      tokens.access_token,
      async (client) => (await client.listTools()).tools,
    );
    assert.sameMembers(
      tools.map((tool) => tool.name),
      ['list_courses', ...Object.keys(COURSE_AGENT_ACTIONS)],
    );
    const closeTool = tools.find((tool) => tool.name === 'close_issues');
    assert.deepInclude(closeTool?.annotations, {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
    });
    const deleteExtensionTool = tools.find((tool) => tool.name === 'delete_publishing_extension');
    assert.deepInclude(deleteExtensionTool?.annotations, {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
    });

    const call = (name: string, args: Record<string, unknown>) =>
      callTool(tokens.access_token, name, args);

    // Refused before course access, and refused with Viewer role.
    assert.include(
      (await call('close_issues', { course_id: '1', issue_ids: [issueId] })).text,
      'does not have access',
    );
    await insertCoursePermissionsByUserUid({
      course_id: '1',
      uid: staff.uid,
      course_role: 'Viewer',
      authn_user_id: '1',
    });
    assert.include(
      (await call('close_issues', { course_id: '1', issue_ids: [issueId] })).text,
      'requires Editor',
    );

    // Runs as Editor, and still enforces refined cross-field validation from the action schema.
    await updateCoursePermissionsRole({
      course_id: '1',
      user_id: staff.id,
      course_role: 'Editor',
      authn_user_id: '1',
    });
    const closed = await call('close_issues', { course_id: '1', issue_ids: [issueId] });
    assert.isFalse(closed.isError, closed.text);
    assert.equal(closed.text, 'Closed 1 issue.');

    const invalidCombination = await call('set_assessment_instance_time_limit', {
      course_id: '1',
      course_instance_short_name: 'Sp15',
      assessment_short_name: 'exam1-automaticTestSuite',
      assessment_instance_ids: ['1'],
      change: 'expire_now',
      reopen_closed: true,
    });
    assert.isTrue(invalidCombination.isError);
    assert.include(invalidCombination.text, 'Cannot use reopen_closed with expire_now');
  });

  // OpenAI (ChatGPT/Codex) and Anthropic (Claude) plugin directory reviews reject MCP tools that
  // rely on default annotation values instead of explicitly declaring their title and safety hints.
  test('every tool across all scopes declares an explicit title and MCP annotations', async function () {
    const { tokens } = await connect({ scope: OAUTH_SCOPE_NAMES.join(' ') });
    const tools = await withMcpClient(
      tokens.access_token,
      async (client) => (await client.listTools()).tools,
    );
    assert.isNotEmpty(tools);
    for (const tool of tools) {
      assert.isString(tool.title);
      assert.isNotEmpty(tool.title);
      assert.isBoolean(tool.annotations?.readOnlyHint);
      assert.isBoolean(tool.annotations?.destructiveHint);
      assert.isBoolean(tool.annotations?.idempotentHint);
      assert.isBoolean(tool.annotations?.openWorldHint);
    }
  });
});
