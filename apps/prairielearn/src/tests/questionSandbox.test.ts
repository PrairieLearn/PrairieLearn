import http from 'node:http';
import { text } from 'node:stream/consumers';

import express from 'express';
import { afterAll, assert, beforeAll, describe, it } from 'vitest';

import { withServer } from '@prairielearn/express-test-utils';
import { execute, loadSqlEquiv, queryScalar } from '@prairielearn/postgres';
import { withResolvers } from '@prairielearn/utils';
import { IdSchema } from '@prairielearn/zod';

import { config } from '../lib/config.js';
import { features } from '../lib/features/index.js';
import {
  generateQuestionSandboxBootstrapToken,
  getQuestionSandboxOrigin,
} from '../lib/question-sandbox.js';
import { PostgresSessionStore } from '../lib/session-store.js';
import { generateWorkspaceSandboxSessionCookie } from '../lib/workspace-sandbox.js';
import { makeWorkspaceSandboxMiddleware } from '../middlewares/workspaceSandbox.js';
import { insertCourse } from '../models/course.js';
import { selectQuestionByQid } from '../models/question.js';

import { fetchCheerio } from './helperClient.js';
import * as helperServer from './helperServer.js';
import { type AuthUser, getConfiguredUser, getOrCreateUser, withUser } from './utils/auth.js';
import { withConfig } from './utils/config.js';

const sql = loadSqlEquiv(import.meta.url);
const siteUrl = `http://localhost:${config.serverPort}`;
const sandboxConfig = {
  devMode: false,
  features: { 'question-hosting-update': true },
  questionHostMode: 'cross-origin' as const,
  questionSandboxBaseDomain: 'us.prairielearn-user-content.test',
  serverCanonicalHost: 'https://us.prairielearn.test',
  workspaceSandboxBaseDomain: 'us.prairielearn-user-content.test',
};
const EXPIRED_MESSAGE = 'prairielearn:question-authorization-expired';
const STUDENT_USER: AuthUser = {
  name: 'Student User',
  uid: 'student@example.com',
  uin: 'student',
};

async function request({
  variantId,
  path,
  method = 'GET',
  headers = { 'Sec-Fetch-Site': 'same-origin' },
  cookie,
  body,
  baseUrl = siteUrl,
}: {
  variantId: string;
  path: string;
  method?: string;
  headers?: http.OutgoingHttpHeaders;
  cookie?: string;
  body?: URLSearchParams;
  baseUrl?: string;
}) {
  const received = withResolvers<http.IncomingMessage>();
  const req = http.request(
    new URL(path, baseUrl),
    {
      method,
      headers: {
        ...headers,
        Host: new URL(getQuestionSandboxOrigin({ variantId })).host,
        ...(cookie == null ? {} : { Cookie: cookie }),
        ...(body == null ? {} : { 'Content-Type': 'application/x-www-form-urlencoded' }),
      },
    },
    received.resolve,
  );
  req.on('error', received.reject);
  req.end(body?.toString());
  const response = await received.promise;
  assert.isDefined(response.statusCode);
  return { status: response.statusCode, headers: response.headers, body: await text(response) };
}

async function redeem(
  variantId: string,
  token: string,
  origin = sandboxConfig.serverCanonicalHost,
) {
  return await request({
    variantId,
    path: '/bootstrap',
    method: 'POST',
    headers: { Origin: origin },
    body: new URLSearchParams({ token }),
  });
}

/** Creates a PrairieLearn session and returns the sandbox cookie that refers to it. */
async function bootstrap({
  variantId,
  userId,
  authorizationCookies = { pl2_access_as_administrator: 'active' },
}: {
  variantId: string;
  userId?: string;
  authorizationCookies?: Record<string, string>;
}) {
  const sessionId = crypto.randomUUID();
  await new PostgresSessionStore().set(
    sessionId,
    userId == null ? {} : { user_id: userId, authn_provider_name: 'dev' },
    new Date(Date.now() + 60_000),
  );
  const token = await generateQuestionSandboxBootstrapToken({
    variantId,
    sessionId,
    documentPath: '/',
    authorizationCookies,
  });
  const response = await redeem(variantId, token);
  assert.equal(response.status, 200);
  assert.isDefined(response.headers['set-cookie']);
  return response.headers['set-cookie'][0].split(';')[0];
}

async function createVariant(url: string) {
  const response = await fetchCheerio(url);
  assert.equal(response.status, 200);
  const variantId = response.$('.question-container').attr('data-variant-id');
  assert.isDefined(variantId);
  const form = response.$('form.question-form');
  const submission = await fetchCheerio(url, {
    method: 'POST',
    body: new URLSearchParams({
      __csrf_token: form.find('input[name="__csrf_token"]').val() as string,
      __action: 'save',
      __variant_id: variantId,
    }),
  });
  assert.equal(submission.status, 200);
  const submissionId = submission.$('.js-submission-body').attr('data-submission-id');
  assert.isDefined(submissionId);
  return { variantId, submissionId };
}

describe('question sandbox hosts', { concurrent: false }, () => {
  let userId: string;
  let studentUserId: string;
  let questionId: string;
  let otherQuestionId: string;
  let questionPath: string;
  let variantId: string;
  let submissionId: string;
  let otherVariantId: string;
  let otherSubmissionId: string;
  let studentQuestionPath: string;
  let studentVariantId: string;

  beforeAll(async () => {
    await helperServer.before()();
    userId = (await getConfiguredUser()).id;
    studentUserId = (await getOrCreateUser(STUDENT_USER)).id;
    questionId = (await selectQuestionByQid({ course_id: '1', qid: 'variantAccess' })).id;
    otherQuestionId = (await selectQuestionByQid({ course_id: '1', qid: 'downloadFile' })).id;
    questionPath = `/pl/course/1/question/${questionId}`;
    ({ variantId, submissionId } = await createVariant(`${siteUrl}${questionPath}/preview`));
    ({ variantId: otherVariantId, submissionId: otherSubmissionId } = await createVariant(
      `${siteUrl}${questionPath}/preview`,
    ));

    await withUser(STUDENT_USER, async () => {
      const assessmentId = await queryScalar(sql.select_assessment_id, IdSchema);
      const assessment = await fetchCheerio(
        `${siteUrl}/pl/course_instance/1/assessment/${assessmentId}`,
      );
      const href = assessment
        .$('a:contains("Test access to a variant and its resources")')
        .attr('href');
      assert.isDefined(href);
      studentQuestionPath = href.replace(/\/$/, '');
      ({ variantId: studentVariantId } = await createVariant(siteUrl + href));
    });
  });
  afterAll(helperServer.after);

  it('redeems a bootstrap token once, on its own host, from the trusted origin', async () => {
    await withConfig(sandboxConfig, async () => {
      const generateToken = () =>
        generateQuestionSandboxBootstrapToken({
          variantId,
          sessionId: 'session',
          documentPath: `${questionPath}/preview?x=</script>`,
          authorizationCookies: {},
        });
      const token = await generateToken();

      assert.equal(
        (await redeem(variantId, token, getQuestionSandboxOrigin({ variantId }))).status,
        403,
      );
      assert.equal((await redeem(otherVariantId, token)).status, 401);

      const responses = await Promise.all([redeem(variantId, token), redeem(variantId, token)]);
      responses.sort((a, b) => a.status - b.status);
      const [response, replay] = responses;
      assert.equal(response.status, 200);
      assert.equal(response.headers['cache-control'], 'no-store');
      assert.include(response.body, `window.location.replace("${questionPath}/preview?x=`);
      assert.lengthOf(response.body.match(/<\/script>/g) ?? [], 1);
      const cookies = response.headers['set-cookie'];
      assert.isDefined(cookies);
      assert.lengthOf(cookies, 1);
      assert.match(cookies[0], /^__Host-pl_question_session=/);
      for (const attribute of ['HttpOnly', 'Secure', 'Partitioned', 'SameSite=None', 'Path=/']) {
        assert.include(cookies[0], attribute);
      }
      assert.equal(replay.status, 401);
      assert.include(replay.body, EXPIRED_MESSAGE);
      assert.isUndefined(replay.headers['set-cookie']);

      const expiredToken = await generateToken();
      await execute(sql.expire_bootstrap_tokens);
      assert.equal((await redeem(variantId, expiredToken)).status, 401);

      const oversized = await redeem(variantId, 'a'.repeat(9 * 1024));
      assert.equal(oversized.status, 413);
      assert.notInclude(oversized.body, EXPIRED_MESSAGE);
    });
  });

  it("serves the variant's course files", async () => {
    await withConfig(sandboxConfig, async () => {
      const cookie = await bootstrap({ variantId, userId });
      const generatedFile = `${questionPath}/generatedFilesQuestion/variant/${variantId}/file.txt`;
      for (const [path, body] of [
        [generatedFile, 'This data is generated by code.'],
        [
          `${questionPath}/generatedFilesQuestion/submission/${submissionId}/file.txt`,
          'This data is generated by code.',
        ],
        [`${questionPath}/submission/${submissionId}/file/submission.txt`, 'Submitted data.'],
        [`${questionPath}/clientFilesCourse/data.txt`, ''],
        ['/pl/course/1/elements/course-element/course-element.js', ''],
        [`/pl/course_instance/1/instructor/question/${questionId}/clientFilesCourse/data.txt`, ''],
      ]) {
        const response = await request({ variantId, path, cookie });
        assert.equal(response.status, 200, path);
        assert.include(response.body, body);
        assert.include(response.headers['cache-control'], 'no-store');
        assert.equal(
          response.headers['content-security-policy'],
          "frame-ancestors 'self' https://us.prairielearn.test;",
        );
        assert.equal(response.headers['cross-origin-resource-policy'], 'same-origin');
        assert.equal(response.headers['origin-agent-cluster'], '?1');
        for (const header of ['access-control-allow-origin', 'x-frame-options', 'set-cookie']) {
          assert.isUndefined(response.headers[header]);
        }
      }

      const head = await request({ variantId, path: generatedFile, method: 'HEAD', cookie });
      assert.equal(head.status, 200);

      const cacheable = await request({
        variantId,
        path: '/pl/course/1/cacheableElements/hash/course-element/course-element.js',
        cookie,
      });
      assert.equal(cacheable.status, 200);
      assert.include(cacheable.headers['cache-control'], 'immutable');
      assert.isUndefined(cacheable.headers['set-cookie']);
    });
  });

  it('serves student files only under the course instance that owns the variant', async () => {
    await withConfig(sandboxConfig, async () => {
      const cookie = await bootstrap({ variantId: studentVariantId, userId: studentUserId });
      const file = `generatedFilesQuestion/variant/${studentVariantId}/file.txt`;
      const requestPath = (path: string) => request({ variantId: studentVariantId, path, cookie });

      assert.equal((await requestPath(`${studentQuestionPath}/${file}`)).status, 200);
      assert.equal(
        (await requestPath('/pl/course_instance/1/clientFilesCourse/data.txt')).status,
        200,
      );
      for (const path of [
        `${studentQuestionPath.replace('course_instance/1/', 'course_instance/2/')}/${file}`,
        '/pl/course_instance/2/clientFilesCourse/data.txt',
      ]) {
        assert.equal((await requestPath(path)).status, 404);
      }

      // The student is bound to this variant but isn't allowed to use the instructor routes.
      const instructorResponse = await requestPath(`${questionPath}/${file}`);
      assert.equal(instructorResponse.status, 403);
      assert.include(instructorResponse.body, EXPIRED_MESSAGE);
      assert.notInclude(instructorResponse.body, STUDENT_USER.uid);
    });
  });

  it('rejects other origins, methods, routes, and variants', async () => {
    await withConfig(sandboxConfig, async () => {
      const cookie = await bootstrap({ variantId, userId });
      const path = `${questionPath}/clientFilesCourse/data.txt`;

      for (const headers of [
        {},
        { 'Sec-Fetch-Site': 'same-site' },
        { 'Sec-Fetch-Site': 'same-origin', Origin: 'null' },
        { Origin: getQuestionSandboxOrigin({ variantId: otherVariantId }) },
        { Origin: sandboxConfig.serverCanonicalHost },
      ]) {
        assert.equal((await request({ variantId, path, cookie, headers })).status, 403);
      }
      const ownOrigin = { Origin: getQuestionSandboxOrigin({ variantId }) };
      assert.equal((await request({ variantId, path, cookie, headers: ownOrigin })).status, 200);

      for (const method of ['POST', 'OPTIONS', 'DELETE']) {
        assert.equal((await request({ variantId, path, cookie, method })).status, 405);
      }

      for (const path of [
        '/',
        '/bootstrap',
        '/pl',
        '/pl/login',
        '/pl/webhooks/ping',
        '/pl/api/v1/course_instances/1',
        '/pl/course/1/trpc/anything',
        '/socket.io/?EIO=4&transport=polling',
        '/assets/elements/hash/pl-figure/pl-figure.css',
        '/pl/static/elements/pl-figure/pl-figure.css',
        `${questionPath}/preview`,
        `${questionPath}/preview/variant/${variantId}/submission/${submissionId}`,
        `/pl/course/1/question/${otherQuestionId}/clientFilesQuestion/data.txt`,
        `/pl/course/999999/question/${questionId}/clientFilesCourse/data.txt`,
        `/pl/course_instance/999999/instructor/question/${questionId}/clientFilesCourse/data.txt`,
        `${questionPath}/generatedFilesQuestion/variant/${otherVariantId}/file.txt`,
        `${questionPath}/generatedFilesQuestion/submission/${otherSubmissionId}/file.txt`,
        `${questionPath}/submission/${otherSubmissionId}/file/submission.txt`,
        `${studentQuestionPath}/clientFilesCourse/data.txt`,
      ]) {
        const response = await request({ variantId, path, cookie });
        assert.include([403, 404], response.status, path);
        // Socket.IO answers for itself, before Express.
        if (!path.startsWith('/socket.io')) assert.equal(response.status, 404, path);
      }
    });
  });

  it("allows shared elements only from the question's course", async () => {
    const consumingCourse = await insertCourse({
      institution_id: '1',
      short_name: 'CONSUMER',
      title: 'Consuming course',
      display_timezone: 'America/Chicago',
      path: '/nonexistent',
      repository: null,
      branch: 'master',
      authn_user_id: userId,
    });
    const { variantId: sharedVariantId } = await createVariant(`${siteUrl}${questionPath}/preview`);
    await execute(sql.update_variant_course, {
      course_id: consumingCourse.id,
      variant_id: sharedVariantId,
    });

    await withConfig(sandboxConfig, async () => {
      const cookie = await bootstrap({ variantId: sharedVariantId, userId });
      const requestElement = (coursePath: string) =>
        request({
          variantId: sharedVariantId,
          path: `${coursePath}/elements/course-element/course-element.js`,
          cookie,
        });
      const coursePath = `/pl/course/${consumingCourse.id}`;

      assert.equal((await requestElement(`${coursePath}/sharedElements/course/1`)).status, 200);
      assert.equal(
        (await requestElement(`${coursePath}/sharedElements/course/${consumingCourse.id}`)).status,
        404,
      );
      assert.equal((await requestElement('/pl/course/1')).status, 404);
    });
  });

  it('turns authorization failures into the expired page', async () => {
    await withConfig(sandboxConfig, async () => {
      const path = `${questionPath}/clientFilesCourse/data.txt`;
      const assertExpired = (response: Awaited<ReturnType<typeof request>>, status: number) => {
        assert.equal(response.status, status);
        assert.include(response.body, EXPIRED_MESSAGE);
        assert.equal(response.headers['cache-control'], 'no-store');
        assert.isUndefined(response.headers.location);
        assert.isUndefined(response.headers['hx-redirect']);
        assert.isUndefined(response.headers['set-cookie']);
      };

      assertExpired(await request({ variantId, path }), 401);

      // The session exists but nobody is signed in, so `authn` redirects to the login page.
      const signedOut = await bootstrap({ variantId });
      assertExpired(await request({ variantId, path, cookie: signedOut }), 401);
      const htmxResponse = await request({
        variantId,
        path,
        cookie: signedOut,
        headers: { 'Sec-Fetch-Site': 'same-origin', 'HX-Request': 'true' },
      });
      assertExpired(htmxResponse, 403);

      // A missing sharing name renders a main-site page with a 200 status.
      const cookie = await bootstrap({ variantId, userId });
      await features.enable('question-sharing', { institution_id: '1', course_id: '1' });
      const publicResponse = await request({
        variantId,
        path: `/pl/public/course/1/question/${questionId}/clientFilesQuestion/data.txt`,
        cookie,
      });
      assertExpired(publicResponse, 403);
      assert.notInclude(publicResponse.body, 'sharing name');

      await withConfig({ features: { 'question-hosting-update': false } }, async () => {
        assertExpired(await request({ variantId, path, cookie }), 403);
      });
    });
  });

  it('reauthorizes with the trusted cookie snapshot only', async () => {
    await withConfig(sandboxConfig, async () => {
      const path = `${questionPath}/clientFilesCourse/data.txt`;

      const cookie = await bootstrap({ variantId, userId });
      const withHostCookie = `${cookie}; pl2_requested_course_role=None`;
      assert.equal((await request({ variantId, path, cookie: withHostCookie })).status, 200);

      const snapshotCookie = await bootstrap({
        variantId,
        userId,
        authorizationCookies: {
          pl2_access_as_administrator: 'active',
          pl2_requested_course_role: 'None',
        },
      });
      assert.equal((await request({ variantId, path, cookie: snapshotCookie })).status, 403);
    });
  });

  it('accepts only session cookies issued for this question host', async () => {
    await withConfig(sandboxConfig, async () => {
      const path = `${questionPath}/clientFilesCourse/data.txt`;
      const otherCookie = await bootstrap({ variantId: otherVariantId, userId });
      assert.equal((await request({ variantId, path, cookie: otherCookie })).status, 401);

      const workspaceToken = generateWorkspaceSandboxSessionCookie({
        workspaceId: variantId,
        sessionId: 'session',
        publicQuestionEndpoint: false,
        authorizationCookies: {},
      });
      const cookie = `__Host-pl_question_session=${workspaceToken}`;
      assert.equal((await request({ variantId, path, cookie })).status, 401);
    });
  });

  it('returns 404 on question hosts in same-origin mode', async () => {
    await withConfig({ ...sandboxConfig, questionHostMode: 'same-origin' }, async () => {
      for (const path of ['/', '/pl/webhooks/ping', `${questionPath}/clientFilesCourse/data.txt`]) {
        assert.equal((await request({ variantId, path })).status, 404);
      }
    });
  });

  it('passes through the workspace middleware when both kinds share a base domain', async () => {
    await withConfig({ ...sandboxConfig, workspaceHostMode: 'cross-origin' }, async () => {
      const app = express()
        .use(makeWorkspaceSandboxMiddleware())
        .use((_req, res) => {
          res.send('application');
        });
      await withServer(app, async ({ url: baseUrl }) => {
        const response = await request({ variantId, path: '/', baseUrl });
        assert.equal(response.body, 'application');
      });
    });
  });

  it('allows other origins to load public assets', async () => {
    const response = await fetch(`${siteUrl}/assets/elements/hash/pl-figure/pl-figure.css`);
    assert.equal(response.headers.get('access-control-allow-origin'), '*');
  });
});
