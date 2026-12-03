import * as crypto from 'node:crypto';
import * as path from 'node:path';

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { SkillsClient } from '@modelcontextprotocol/client/ext/skills';
import * as cheerio from 'cheerio';
import { execa } from 'execa';
import fetchCookie from 'fetch-cookie';
import fs from 'fs-extra';
import { errors } from 'oidc-provider';
import { afterAll, assert, beforeAll, describe, expect, test } from 'vitest';

import { execute, loadSqlEquiv } from '@prairielearn/postgres';

import { OauthRecordAdapter } from '../ee/lib/oauth/adapter.js';
import { selectOptionalOauthRecord } from '../ee/models/oauth-record.js';
import { config } from '../lib/config.js';
import {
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
const REDIRECT_URI = 'http://127.0.0.1:9/callback';

const siteUrl = `http://localhost:${config.serverPort}`;

function newBrowser(jar?: InstanceType<typeof fetchCookie.toughCookie.CookieJar>) {
  return fetchCookie(fetch, jar);
}
type Browser = ReturnType<typeof newBrowser>;

/**
 * Connects an agent the way a real one does: it registers, the signed-in user approves it in a
 * browser (`browser` keeps that browser's cookies), and it exchanges the code for tokens.
 */
async function connect({
  browser = newBrowser(),
  scope = 'skills:read',
}: { browser?: Browser; scope?: string } = {}) {
  const registration = await fetch(`${siteUrl}/pl/oauth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_name: 'Test agent',
      redirect_uris: [REDIRECT_URI],
      token_endpoint_auth_method: 'none',
      // Claude Code names the scope it will ask for, which the library only accepts if it knows it.
      scope,
    }),
  });
  assert.equal(registration.status, 201);
  const { client_id } = (await registration.json()) as { client_id: string };

  const verifier = crypto.randomBytes(32).toString('base64url');
  const approvalPage = await browser(
    `${siteUrl}/pl/oauth/authorize?${new URLSearchParams({
      response_type: 'code',
      client_id,
      redirect_uri: REDIRECT_URI,
      code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
      scope,
      resource: `${siteUrl}/pl/mcp`,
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
      client_id,
      redirect_uri: REDIRECT_URI,
      code_verifier: verifier,
    }),
  });
  assert.equal(tokens.status, 200);
  return {
    client_id,
    approvalPageText: $('h1').parent().text(),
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

describe('MCP server', { timeout: 60_000, concurrent: false }, function () {
  const originalConfig = {
    isEnterprise: config.isEnterprise,
    features: config.features,
    mcpOauthRegistrationsPerHour: config.mcpOauthRegistrationsPerHour,
  };

  beforeAll(async () => {
    // Enterprise routes must be mounted before starting the test server.
    Object.assign(config, {
      isEnterprise: true,
      features: { ...config.features, 'mcp-server': true },
      // Registrations are counted in Redis across test runs.
      mcpOauthRegistrationsPerHour: Infinity,
    });
    await helperServer.before()();
  });

  afterAll(helperServer.after);
  afterAll(() => {
    Object.assign(config, originalConfig);
  });

  test('a request without a token is told where to sign in', async function () {
    const res = await fetch(`${siteUrl}/pl/mcp`, { method: 'POST' });
    assert.equal(res.status, 401);
    assert.include(
      res.headers.get('www-authenticate'),
      `resource_metadata="${siteUrl}/.well-known/oauth-protected-resource/pl/mcp"`,
    );

    const resource = await fetch(`${siteUrl}/.well-known/oauth-protected-resource/pl/mcp`);
    const issuer = `${siteUrl}/pl/oauth`;
    assert.deepEqual((await resource.json()).authorization_servers, [issuer]);

    // The address RFC 8414 gives for an issuer with a path, which is not where the library is.
    const server = await fetch(`${siteUrl}/.well-known/oauth-authorization-server/pl/oauth`);
    const metadata = await server.json();
    assert.equal(metadata.issuer, issuer);
    assert.equal(metadata.token_endpoint, `${issuer}/token`);
    assert.equal(metadata.registration_endpoint, `${issuer}/register`);
  });

  test('an agent the user approves can read the skills', async function () {
    const { approvalPageText, tokens } = await connect();
    assert.include(approvalPageText, 'an app on this computer, at 127.0.0.1.');
    // Without a refresh token the user would have to approve again every hour.
    assert.isString(tokens.refresh_token);

    await withMcpClient(tokens.access_token, async (client) => {
      const { tools } = await client.listTools();
      assert.sameMembers(
        tools.map((tool) => tool.name),
        ['get_skill'],
      );

      const result = await client.callTool({
        name: 'get_skill',
        arguments: { name: 'prairielearn-questions' },
      });
      assert.include((result.content as { text: string }[])[0].text, '# PrairieLearn questions');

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

  test('tokens are stored only as hashes', async function () {
    const { tokens } = await connect();
    for (const [model, token] of [
      ['AccessToken', tokens.access_token],
      ['RefreshToken', tokens.refresh_token],
    ]) {
      assert.isNull(await selectOptionalOauthRecord({ model, id: token }));
      const record = await selectOptionalOauthRecord({
        model,
        id: crypto.createHash('sha256').update(token).digest('hex'),
      });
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
      id: crypto.createHash('sha256').update(tokens.access_token).digest('hex'),
    });
    assert.equal(record!.user_id, otherUser.id);
  });

  test('the settings page lists a connected agent and can disconnect it', async function () {
    const { tokens } = await connect();
    const settings = await fetch(`${siteUrl}/pl/settings`);
    const $ = cheerio.load(await settings.text());
    assert.equal($('#agent-server-address').val(), `${siteUrl}/pl/mcp`);
    assert.include($('.list-group-item').text(), 'Test agent');

    const record = await selectOptionalOauthRecord({
      model: 'AccessToken',
      id: crypto.createHash('sha256').update(tokens.access_token).digest('hex'),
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

  test('a refresh token replaced moments ago still works', async function () {
    const { client_id, tokens } = await connect();
    assert.equal((await refresh(client_id, tokens.refresh_token)).status, 200);
    // As when two of an agent's sessions refresh at once.
    const again = await refresh(client_id, tokens.refresh_token);
    assert.equal(again.status, 200);
    assert.notEqual(await mcpStatus((await again.json()).access_token), 401);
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

  test('registration is refused over the hourly limit', async function () {
    config.mcpOauthRegistrationsPerHour = 0;
    try {
      const res = await fetch(`${siteUrl}/pl/oauth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ redirect_uris: [REDIRECT_URI], token_endpoint_auth_method: 'none' }),
      });
      assert.equal(res.status, 429);
    } finally {
      config.mcpOauthRegistrationsPerHour = Infinity;
    }
  });

  test('an agent is offered only the tools the user allowed', async function () {
    const { approvalPageText, tokens } = await connect({ scope: 'course:sync' });
    assert.include(approvalPageText, 'Sync courses you can edit');
    assert.notInclude(approvalPageText, "Read PrairieLearn's instructions");
    const tools = await withMcpClient(
      tokens.access_token,
      async (client) => (await client.listTools()).tools,
    );
    assert.sameMembers(
      tools.map((tool) => tool.name),
      ['sync_course'],
    );
  });

  describe('sync_course', function () {
    let fixture: CourseRepoFixture;
    let courseId: string;

    beforeAll(async () => {
      fixture = await createCourseRepoFixture({
        populateOrigin: (dir) => syncUtil.writeCourseToDirectory(syncUtil.getCourseData(), dir),
      });
      courseId = (await syncUtil.syncCourseData(fixture.courseLiveDir)).courseId;
      await updateCourseRepository({ courseId, repository: fixture.courseOriginDir });
    });

    test("pulls and syncs what was pushed, with the user's own access", async function () {
      const { tokens } = await connect({ scope: 'course:sync' });
      const sync = () => callTool(tokens.access_token, 'sync_course', { course_id: courseId });
      // The development user is an administrator, which must not count for an agent.
      assert.include((await sync()).text, 'does not have access');

      const user = await insertCoursePermissionsByUserUid({
        course_id: courseId,
        uid: config.authUid!,
        course_role: 'Viewer',
        authn_user_id: '1',
      });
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
      assert.isFalse(synced.isError);
      assert.equal((await selectCourseById(courseId)).title, 'Pushed title');
    });
  });

  test("course data is read with the user's own access", async function () {
    const { tokens } = await connect({ scope: 'course_data:read' });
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
    assert.include((await call('list_course_datasets', {})).text, '\nquestions: ');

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
});
