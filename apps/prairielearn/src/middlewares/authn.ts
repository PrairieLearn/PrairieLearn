import asyncHandler from 'express-async-handler';
import z from 'zod';

import { HttpStatusError } from '@prairielearn/error';
import * as sqldb from '@prairielearn/postgres';
import { getCheckedSignedTokenData } from '@prairielearn/signed-token';
import { IdSchema } from '@prairielearn/zod';

import * as authnLib from '../lib/authn.js';
import { type LoadUserAuth } from '../lib/authn.types.js';
import { dangerousFullSystemAuthz } from '../lib/authz-data-lib.js';
import { config } from '../lib/config.js';
import { clearCookie, setCookie } from '../lib/cookie.js';
import { isEnterprise } from '../lib/license.js';
import { selectCourseInstanceById } from '../models/course-instances.js';
import { ensureUncheckedEnrollment } from '../models/enrollment.js';

const sql = sqldb.loadSqlEquiv(import.meta.url);

export default asyncHandler(async (req, res, next) => {
  res.locals.is_administrator = false;
  res.locals.lockdown_browser = false;

  if (req.method === 'OPTIONS') {
    // don't authenticate for OPTIONS requests, as these are just for CORS
    next();
    return;
  }

  if (req.path.startsWith('/pl/webhooks/')) {
    // Webhook callbacks should not be authenticated
    next();
    return;
  }

  if (req.path.startsWith('/pl/api/')) {
    // API calls will be authenticated outside this normal flow using tokens
    next();
    return;
  }

  // The course agent service calls its tool routes with its own credentials, so these requests
  // have no session. The path matches where server.ts mounts the tools router, ignoring case as
  // Express does, so a session can't reach the router through a variant this skips.
  const courseAgentTools = /^\/pl\/course\/(\d+)\/course_agent\/tools(\/preview)?(?:\/|$)/i.exec(
    req.path,
  );
  if (courseAgentTools && isEnterprise()) {
    const {
      PREVIEW_COOKIE,
      authenticateCourseAgentPreviewRequest,
      authenticateCourseAgentToolRequest,
    } = await import('../ee/lib/course-agent/authn.js');
    const [, courseId, preview] = courseAgentTools;
    // Previews open in the agent's browser, which must never hold the service token.
    const agent = preview
      ? await authenticateCourseAgentPreviewRequest(req.cookies[PREVIEW_COOKIE], courseId)
      : await authenticateCourseAgentToolRequest({
          authorization: req.header('Authorization'),
          conversationId: req.header('X-Course-Agent-Conversation'),
          courseId,
        });
    if ('error' in agent) {
      res.status(agent.status).send({ message: agent.error });
      return;
    }
    res.locals.authn_user = agent.user;
    res.locals.authn_is_administrator = agent.is_administrator;
    res.locals.is_administrator = agent.is_administrator;
    if ('preview_question_id' in agent) {
      res.locals.preview_question_id = agent.preview_question_id;
    }
    next();
    return;
  }

  authnSession(req, res, next);
});

// The workspace proxy calls this middleware directly because the app inside
// the container defines its own routes. Even if the app uses a path like
// /pl/api/ or handles OPTIONS requests, the proxy still needs to authenticate
// the browser session before forwarding the request.
export const authnSession = asyncHandler(async (req, res, next) => {
  // look for load-testing override cookie
  if (req.cookies.load_test_token) {
    const data = getCheckedSignedTokenData(req.cookies.load_test_token, config.secretKey, {
      maxAge: 24 * 60 * 60 * 1000,
    });

    if (!data?.uuid || typeof data.uuid !== 'string' || !z.uuid().safeParse(data.uuid).success) {
      throw new Error('invalid load_test_token');
    }

    const uuid = data.uuid;

    const authnParams: LoadUserAuth = {
      uid: `loadtest+${uuid}@prairielearn.com`,
      uin: `loadtest+${uuid}`,
      name: `Load Test ${uuid}`,
      provider: 'LoadTest',
    };

    await authnLib.loadUser(req, res, authnParams, {
      redirect: false,
    });

    const loadTestCourseInstance = await sqldb.queryOptionalRow(
      sql.select_load_test_course_instance,
      { user_id: res.locals.authn_user.id },
      z.object({
        course_instance_id: IdSchema,
        has_joined_enrollment: z.boolean(),
      }),
    );

    if (loadTestCourseInstance && !loadTestCourseInstance.has_joined_enrollment) {
      const courseInstance = await selectCourseInstanceById(
        loadTestCourseInstance.course_instance_id,
      );

      // Load-test enrollment is system-initiated setup, so record the system as the audit actor.
      await ensureUncheckedEnrollment({
        userId: res.locals.authn_user.id,
        authzData: dangerousFullSystemAuthz(),
        courseInstance,
        requiredRole: ['System'],
        actionDetail: 'implicit_joined',
      });
    }

    return next();
  }

  // In dev mode, by default, we'll authenticate the user automatically using
  // the UID, name, and UIN specified in the config. This is to reduce the
  // friction of getting started with PrairieLearn.
  //
  // If an authentication cookie is already present, we won't set a new one.
  //
  // If the user clicks "Log out" in dev mode, we'll set a special cookie to
  // prevent this automatic authentication. The user will get bounced to the
  // login page like they would in production. They then have two options:
  //
  // - Use the "bypass" authentication option on the login page to log in as
  //   the user configured by `config.authUid` etc (see `pages/authLoginDev`).
  // - Log in as a specific UID/name/UIN (see `pages/authLogin`).
  if (config.devMode && !req.cookies.pl2_disable_auto_authn && req.session.user_id == null) {
    let uid = config.authUid;
    let name = config.authName;
    let uin = config.authUin;

    // We allow unit tests to override the user. Unit tests may also override the req_date
    // (middlewares/date.js) and the req_mode (middlewares/authzCourseOrInstance.js).
    if (req.cookies.pl_test_user === 'test_student') {
      uid = 'student@example.com';
      name = 'Student User';
      uin = '000000001';
    } else if (req.cookies.pl_test_user === 'test_instructor') {
      uid = 'instructor@example.com';
      name = 'Instructor User';
      uin = '100000000';
    }

    if (!uid) throw new Error('Missing uid');

    const authnParams: LoadUserAuth = {
      uid,
      uin,
      name,
      provider: 'dev',
    };

    await authnLib.loadUser(req, res, authnParams, {
      redirect: false,
    });
    return next();
  }

  if (req.session.user_id == null || req.session.authn_provider_name == null) {
    // The user is not authenticated.

    // Clear the auth cookie in case it was bad
    clearCookie(res, ['pl_authn', 'pl2_authn']);

    if (authnLib.isBackgroundAuthRequest(req)) {
      throw new HttpStatusError(401, 'Your session has expired. Sign in again to continue.');
    }

    // If we're in the middle of a PrairieTest login flow, propagate that to
    // the login page so we can show a message to the user.
    let query = '';
    if (req.baseUrl === '' && req.path === '/pl/prairietest/auth') {
      query = '?service=PrairieTest';
    }

    const loginUrl = `/pl/login${query}`;

    // If this request is being made by HTMX, use the special `HX-Redirect`
    // header to redirect the page as a whole, not just the response.
    if (req.get('HX-Request')) {
      // Instead of redirecting to `req.originalUrl`, we redirect back to the
      // page from which the HTMX request was made. This ensures that users
      // don't end up redirected to a route that renders HTML that's meant to
      // be embedded in another page.
      //
      // Fall back to the home page if we're somehow missing this header.
      setCookie(res, ['preAuthUrl', 'pl2_pre_auth_url'], req.get('HX-Current-URL') ?? '/pl');
      res.set('HX-Redirect', loginUrl);

      // Note that Node doesn't allow us to set headers if the response is a
      // redirect, so we send this as a 200 response. HTMX will perform the
      // redirect on the client.
      //
      // https://stackoverflow.com/questions/39997413/how-to-pass-headers-while-doing-res-redirect-in-express-js
      res.send();
      return;
    }

    // first set the preAuthUrl cookie for redirection after authn
    setCookie(res, ['preAuthUrl', 'pl2_pre_auth_url'], req.originalUrl);

    res.redirect(loginUrl);
    return;
  }

  const authnParams: LoadUserAuth = {
    user_id: req.session.user_id,
    provider: req.session.authn_provider_name,
  };

  await authnLib.loadUser(req, res, authnParams, {
    redirect: false,
    preserveLockdownBrowser: true,
  });

  // Surface the LockDown Browser flag recorded on the session at PT->PL
  // login so pages can gate LDB-specific UI: showing the navbar "End exam"
  // control and hiding the file-picker form whose OS dialog would let
  // students open desktop files.
  res.locals.lockdown_browser = req.session.lockdown_browser ?? false;

  next();
});
