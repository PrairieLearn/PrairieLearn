import { describe, expect, it, vi } from 'vitest';

import { normalizeQuestionQid } from '@prairielearn/course-agent-types';

import {
  buildPlTargetUrl,
  isAllowedCoursePreviewPath,
  isPublicPreviewAssetPath,
  parsePreviewPath,
  sanitizePreviewResponse,
} from '../browser/preview-requests.js';
import type { CourseSandbox } from '../sandbox/sandbox.js';

import { previewQuestion } from './question-preview.js';

describe('question preview helpers', () => {
  it('normalizes question directory paths including bare questions/', () => {
    expect(normalizeQuestionQid('addVectors')).toBe('addVectors');
    expect(normalizeQuestionQid('questions/kinematics/freeFall/')).toBe('kinematics/freeFall');
    expect(normalizeQuestionQid('/questions/')).toBe('');
  });

  it('rejects scheme-relative and backslash paths to prevent SSRF', () => {
    expect(parsePreviewPath('/pl/course/1/course_agent/tools/question/4/preview?x=1')?.href).toBe(
      'http://preview.internal/pl/course/1/course_agent/tools/question/4/preview?x=1',
    );
    expect(
      parsePreviewPath('///evil.example.com/pl/course/1/course_agent/tools/question/4/preview'),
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
        '/pl/course/10/course_agent/tools/question/4/preview',
      ),
    ).toBe(true);
    expect(
      isAllowedCoursePreviewPath(
        '10',
        'POST',
        '/pl/course/10/course_agent/tools/question/4/preview/',
      ),
    ).toBe(true);
    expect(
      isAllowedCoursePreviewPath(
        '10',
        'GET',
        '/pl/course/10/course_agent/tools/question/4/clientFilesQuestion/diagram.png',
      ),
    ).toBe(true);
    expect(
      isAllowedCoursePreviewPath(
        '10',
        'GET',
        '/pl/course/10/course_agent/tools/clientFilesCourse/shared.png',
      ),
    ).toBe(true);
    expect(
      isAllowedCoursePreviewPath(
        '10',
        'GET',
        '/pl/course/10/course_agent/tools/sharedElements/course/2/elements/el/el.js',
      ),
    ).toBe(true);
    expect(
      isAllowedCoursePreviewPath(
        '10',
        'GET',
        '/pl/course/99/course_agent/tools/question/4/preview',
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
          Location: '/pl/course/1/course_agent/tools/question/4/preview?variant_id=8',
          'Set-Cookie': 'pl2_session=secret',
        },
      }),
      'https://us.prairielearn.com',
    );
    expect(sanitized.headers.get('Set-Cookie')).toBeNull();
    expect(sanitized.headers.get('Location')).toBe(
      'http://preview.internal/pl/course/1/course_agent/tools/question/4/preview?variant_id=8',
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

  it('opens a preview, passes synced commit hash, and distinguishes old PL servers', async () => {
    const commitHash = 'b'.repeat(40);
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        Response.json({
          questionId: '42',
          qid: 'addVectors',
          title: 'Add two vectors',
          previewPath: '/pl/course/1/course_agent/tools/question/42/preview',
          assetsPrefix: '/custom-assets',
          commitHash,
          syncErrors: null,
          syncWarnings: 'Unused tag',
          diagnostics: [
            {
              line: 5,
              column: 3,
              severity: 'warning',
              message: 'Use pl-figure instead of img.',
            },
          ],
        }),
      )
      .mockResolvedValueOnce(Response.json({ message: 'Not found.' }, { status: 404 }));

    const open = vi.fn(async () => 'Rendered snapshot');
    const hasUnsavedPathChanges = vi.fn(async () => true);
    const sandbox = { hasUnsavedPathChanges } as unknown as DurableObjectStub<CourseSandbox>;
    const context = {
      plUrl: 'https://pl.test',
      serviceToken: 'tok',
      conversationId: 'conv-1',
      courseId: '1',
    };
    const source = { type: 'github' as const, repository: 'Org/course', branch: 'main' };

    try {
      const reply = await previewQuestion({
        context,
        sandbox,
        source,
        question: 'questions/addVectors/',
        open,
      });

      expect(reply.success).toBe(true);
      expect(hasUnsavedPathChanges).toHaveBeenCalledWith(
        source,
        'questions/addVectors',
        commitHash,
      );
      expect(reply.text).toContain('Rendered snapshot');
      expect(open).toHaveBeenCalledWith(
        'http://preview.internal/pl/course/1/course_agent/tools/question/42/preview',
        '/custom-assets',
      );
      expect(reply.text).toContain('has unsaved edits in your checkout');
      expect(reply.text).toContain('line 5:3 [warning] Use pl-figure instead of img.');

      const oldServer = await previewQuestion({
        context,
        sandbox,
        source,
        question: 'addVectors',
        open,
      });
      expect(oldServer).toEqual({
        success: false,
        text: 'Question previews are not available on this PrairieLearn server yet.',
      });
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
