import { describe, expect, it, vi } from 'vitest';

import { normalizeQuestionQid } from '@prairielearn/course-agent-types';

import {
  buildPlTargetUrl,
  isAllowedCoursePreviewPath,
  isPublicPreviewAssetPath,
  parsePreviewPath,
  sanitizePreviewResponse,
} from '../browser/preview-requests.js';

import { resolveQuestionPreview } from './question-preview.js';
import { resolveSubmissionPreview } from './submission-preview.js';

describe('question preview helpers', () => {
  it('normalizes question directory paths including bare questions/', () => {
    expect(normalizeQuestionQid('addVectors')).toBe('addVectors');
    expect(normalizeQuestionQid('questions/kinematics/freeFall/')).toBe('kinematics/freeFall');
    expect(normalizeQuestionQid('/questions/')).toBe('');
  });

  it('rejects scheme-relative and backslash paths to prevent SSRF', () => {
    expect(
      parsePreviewPath('/pl/course/1/course_agent/tools/preview/question/4/preview?x=1')?.href,
    ).toBe('http://preview.internal/pl/course/1/course_agent/tools/preview/question/4/preview?x=1');
    expect(
      parsePreviewPath(
        '///evil.example.com/pl/course/1/course_agent/tools/preview/question/4/preview',
      ),
    ).toBeNull();
    expect(parsePreviewPath('//evil.example.com/assets/app.js')).toBeNull();
    expect(parsePreviewPath('/\\evil.example.com/assets/app.js')).toBeNull();
    expect(() => buildPlTargetUrl('https://us.prairielearn.com', '//evil.example.com/x')).toThrow();
    expect(buildPlTargetUrl('https://pl.test/sub', '/assets/app.js', '?v=1').href).toBe(
      'https://pl.test/sub/assets/app.js?v=1',
    );
  });

  it('allows only read-only public static asset paths and rejects broad custom prefixes', () => {
    expect(isPublicPreviewAssetPath('GET', '/assets/build/question.js')).toBe(true);
    expect(isPublicPreviewAssetPath('HEAD', '/pl/static/elements/pl-figure.css')).toBe(true);
    expect(isPublicPreviewAssetPath('GET', '/cdn-assets/build/app.css', '/cdn-assets')).toBe(true);
    expect(isPublicPreviewAssetPath('GET', '/pl/course/1/settings', '/')).toBe(false);
    expect(isPublicPreviewAssetPath('GET', '/pl/course/1/settings', '/pl/course')).toBe(false);
    expect(isPublicPreviewAssetPath('GET', '//evil.example/assets/a.js')).toBe(false);
    expect(isPublicPreviewAssetPath('POST', '/assets/build/question.js')).toBe(false);
  });

  it('allows only scoped question preview and asset paths for the bound course', () => {
    expect(
      isAllowedCoursePreviewPath(
        '10',
        'GET',
        '/pl/course/10/course_agent/tools/preview/question/4/preview',
      ),
    ).toBe(true);
    expect(
      isAllowedCoursePreviewPath(
        '10',
        'POST',
        '/pl/course/10/course_agent/tools/preview/question/4/preview/',
      ),
    ).toBe(true);
    expect(
      isAllowedCoursePreviewPath(
        '10',
        'GET',
        '/pl/course/10/course_agent/tools/preview/question/4/clientFilesQuestion/diagram.png',
      ),
    ).toBe(true);
    expect(
      isAllowedCoursePreviewPath(
        '10',
        'GET',
        '/pl/course/10/course_agent/tools/preview/clientFilesCourse/shared.png',
      ),
    ).toBe(true);
    expect(
      isAllowedCoursePreviewPath(
        '10',
        'GET',
        '/pl/course/10/course_agent/tools/preview/sharedElements/course/2/elements/el/el.js',
      ),
    ).toBe(true);
    expect(
      isAllowedCoursePreviewPath(
        '10',
        'GET',
        '/pl/course/99/course_agent/tools/preview/question/4/preview',
      ),
    ).toBe(false);
    expect(
      isAllowedCoursePreviewPath(
        '10',
        'GET',
        '/pl/course/10/course_agent/tools/preview/instance_question/412',
      ),
    ).toBe(true);
    expect(
      isAllowedCoursePreviewPath(
        '10',
        'POST',
        '/pl/course/10/course_agent/tools/preview/instance_question/412',
      ),
    ).toBe(false);
    expect(
      isAllowedCoursePreviewPath(
        '10',
        'POST',
        '/pl/course/10/course_agent/tools/actions/close_issues',
      ),
    ).toBe(false);
  });

  it('strips Set-Cookie headers and rewrites only same-origin redirects', () => {
    const sanitized = sanitizePreviewResponse(
      new Response(null, {
        status: 302,
        headers: {
          Location: '/pl/course/1/course_agent/tools/preview/question/4/preview?variant_id=8',
          'Set-Cookie': 'pl2_session=secret',
        },
      }),
      'https://us.prairielearn.com',
    );
    expect(sanitized.headers.get('Set-Cookie')).toBeNull();
    expect(sanitized.headers.get('Location')).toBe(
      'http://preview.internal/pl/course/1/course_agent/tools/preview/question/4/preview?variant_id=8',
    );

    const external = sanitizePreviewResponse(
      new Response(null, {
        status: 302,
        headers: { Location: 'https://evil.example/phish' },
      }),
      'https://us.prairielearn.com',
    );
    expect(external.headers.get('Location')).toBe('https://evil.example/phish');
  });

  it('reports the synced version without claiming the sandbox matches it', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      Response.json({
        questionId: '42',
        qid: 'addVectors',
        title: 'Add vectors',
        previewPath: '/pl/course/1/course_agent/tools/preview/question/42/preview',
        syncErrors: null,
        syncWarnings: 'warning',
        diagnostics: [{ line: 1, column: 2, severity: 'error', message: 'invalid' }],
      }),
    );
    try {
      const preview = await resolveQuestionPreview(
        { courseId: '1', plUrl: 'https://pl.test', serviceToken: 'test', conversationId: 'id' },
        'questions/addVectors',
      );
      expect(preview.text).toContain('version synced to PrairieLearn');
      expect(preview.text).toContain('warning');
      expect(preview.text).toContain('invalid');
    } finally {
      spy.mockRestore();
    }
  });

  it('resolves read-only student submission previews', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      Response.json({
        courseInstanceShortName: 'Sp26',
        assessmentTid: 'hw1',
        qid: 'addVectors',
        title: 'Add vectors',
        instanceQuestionId: '412',
        variantId: '701',
        submissionId: '891',
        previewPath:
          '/pl/course/1/course_agent/tools/preview/instance_question/412?variant_id=701&submission_id=891',
      }),
    );
    try {
      const preview = await resolveSubmissionPreview(
        { courseId: '1', plUrl: 'https://pl.test', serviceToken: 'test', conversationId: 'id' },
        { instance_question_id: '412' },
      );
      expect(preview.path).toBe(
        '/pl/course/1/course_agent/tools/preview/instance_question/412?variant_id=701&submission_id=891',
      );
      expect(preview.text).toContain('Sp26 / hw1 · instance_question 412 · submission 891');
    } finally {
      spy.mockRestore();
    }
  });
});
