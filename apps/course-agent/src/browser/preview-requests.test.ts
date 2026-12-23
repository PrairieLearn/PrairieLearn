import { expect, it } from 'vitest';

import {
  isAllowedCoursePreviewPath,
  isPublicPath,
  prairieLearnUrl,
  readPreviewBody,
} from './preview-requests.js';

const PREVIEW = '/pl/course/10/course_agent/tools/preview';

it('keeps every request on the PrairieLearn origin', () => {
  for (const path of ['//evil.example/a.js', '///evil.example/a.js', '/\\evil.example/a.js']) {
    const url = new URL(`http://preview.internal${path}`);
    expect(prairieLearnUrl('https://pl.test', url).host).toBe('pl.test');
  }
});

it.each([
  ['GET', '/assets/build/question.js', true],
  ['GET', '/custom/prefix/build/question.js', true],
  ['HEAD', '/pl/static/elements/pl-figure.css', true],
  ['POST', '/assets/build/question.js', false],
  ['GET', '/socket.io/', false],
  ['GET', '/pl', false],
  ['GET', '/PL/course/10/settings', false],
])('fetches %s %s without credentials: %s', (method, path, expected) => {
  expect(isPublicPath(method, path)).toBe(expected);
});

it.each([
  ['GET', `${PREVIEW}/question/4/preview`, true],
  ['POST', `${PREVIEW}/question/4/preview`, true],
  ['DELETE', `${PREVIEW}/question/4/preview`, false],
  ['GET', `${PREVIEW}/instance_question/7`, true],
  ['POST', `${PREVIEW}/instance_question/7`, false],
  ['GET', '/pl/course/99/course_agent/tools/preview/question/4/preview', false],
  ['POST', '/pl/course/10/course_agent/tools/actions/close_issues', false],
])('sends %s %s with credentials: %s', (method, path, expected) => {
  expect(isAllowedCoursePreviewPath('10', method, path)).toBe(expected);
});

it('stops reading a body that is over the limit', async () => {
  const endless = new ReadableStream({
    pull: (controller) => controller.enqueue(new Uint8Array(1024 * 1024)),
  });
  const request = new Request('http://preview.internal/', {
    method: 'POST',
    body: endless,
    duplex: 'half',
  } as RequestInit);
  expect(await readPreviewBody(request)).toBeNull();
});
