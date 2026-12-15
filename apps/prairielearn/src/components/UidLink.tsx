import { html } from '@prairielearn/html';

import { getStudentEnrollmentUrl } from '../lib/client/url.js';

export function UidLink({
  uid,
  enrollmentId,
  courseInstanceId,
}: {
  uid: string;
  enrollmentId?: string | null;
  courseInstanceId?: string;
}) {
  // The enrollment ID is null when the instance owner was never enrolled, e.g.
  // an instructor who viewed the course as a student without enrolling.
  if (!enrollmentId || !courseInstanceId) return uid;
  return html`<a href="${getStudentEnrollmentUrl(courseInstanceId, enrollmentId)}">${uid}</a>`;
}
