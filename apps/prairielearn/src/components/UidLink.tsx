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
  // Enrollment ID is not expected to be null, this is a
  // defensive check for potential old instances with
  // deleted enrollments
  if (!enrollmentId || !courseInstanceId) return uid;
  return html`<a href="${getStudentEnrollmentUrl(courseInstanceId, enrollmentId)}">${uid}</a>`;
}
