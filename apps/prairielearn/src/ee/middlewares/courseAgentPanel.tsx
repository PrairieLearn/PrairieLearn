import { Button } from 'react-bootstrap';

import { renderHtml } from '@prairielearn/react';
import { Hydrate } from '@prairielearn/react/server';
import { generatePrefixCsrfToken } from '@prairielearn/signed-token';

import { getCourseTrpcUrl } from '../../lib/client/url.js';
import { config } from '../../lib/config.js';
import { typedAsyncHandler } from '../../lib/res-locals.js';
import { CourseAgentPanel } from '../components/courseAgent/CourseAgentPanel.js';
import { ScoutIcon } from '../components/courseAgent/ScoutIcon.js';
import { getCourseAgentAvailability } from '../lib/course-agent/access.js';

/**
 * Renders the course agent panel into `res.locals.course_agent_panel` for
 * instructor HTML pages, where PageLayout picks it up.
 */
export default typedAsyncHandler<'course'>(async (req, res, next) => {
  // API and background requests share this middleware but never render PageLayout.
  // Fetch metadata distinguishes browser navigations from fetches that also accept HTML.
  const fetchDestination = req.get('Sec-Fetch-Dest');
  if (
    req.method !== 'GET' ||
    !req.accepts('html') ||
    (fetchDestination && fetchDestination !== 'document') ||
    req.path.includes('/trpc') ||
    req.path.includes('/course_agent/')
  ) {
    next();
    return;
  }

  const availability = await getCourseAgentAvailability(res.locals);
  if (availability.status === 'hidden') return next();
  if (availability.status === 'disabled') {
    const tooltip = 'Ask Scout requires the Viewer course role or higher.';
    res.locals.course_agent_panel = {
      desktop: renderHtml(
        <Button
          variant="outline-light"
          size="sm"
          className="course-agent-launcher text-nowrap pe-auto opacity-50"
          aria-disabled="true"
          data-bs-toggle="tooltip"
          title={tooltip}
          disabled
        >
          Ask Scout
        </Button>,
      ),
      mobile: renderHtml(
        <button
          type="button"
          className="course-agent-launcher navbar-toggler d-inline-flex align-items-center justify-content-center pe-auto opacity-50"
          aria-disabled="true"
          aria-label="Ask Scout"
          data-bs-toggle="tooltip"
          title={tooltip}
          disabled
        >
          <ScoutIcon size={20} />
        </button>,
      ),
    };
    return next();
  }

  const courseId = res.locals.course.id;
  const authnUserId = res.locals.authn_user.id;
  // Bind both CSRF tokens to the authenticated user, including while emulating another user.
  const csrfToken = (url: string) =>
    generatePrefixCsrfToken({ url, authn_user_id: authnUserId }, config.secretKey);
  const initialOpen = req.session.course_agent_panel_open === true;
  res.locals.course_agent_panel = {
    desktop: renderHtml(
      <Hydrate className="d-flex">
        <CourseAgentPanel
          courseId={courseId}
          courseShortName={res.locals.course.short_name}
          authnUserId={authnUserId}
          trpcCsrfToken={csrfToken(getCourseTrpcUrl(courseId))}
          chatCsrfToken={csrfToken(`/pl/course/${courseId}/course_agent`)}
          initialOpen={initialOpen}
          showConversationStats={config.devMode}
        />
      </Hydrate>,
    ),
    mobile: renderHtml(
      <button
        id="course-agent-mobile-launcher"
        type="button"
        className="course-agent-launcher navbar-toggler d-inline-flex align-items-center justify-content-center"
        aria-label="Ask Scout"
        aria-expanded={initialOpen}
        aria-controls="course-agent-panel"
      >
        <ScoutIcon size={20} />
      </button>,
    ),
  };
  next();
});
