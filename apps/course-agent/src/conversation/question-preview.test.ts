import { describe, expect, it, vi } from 'vitest';

import type { CourseSandbox } from '../sandbox/sandbox.js';

import {
  isAllowedCoursePreviewPath,
  isPublicPreviewAssetPath,
  normalizeQuestionQid,
  previewQuestion,
  rewritePreviewRedirect,
} from './question-preview.js';

describe('question preview helpers', () => {
  it('normalizes question directory paths', () => {
    expect(normalizeQuestionQid('addVectors')).toBe('addVectors');
    expect(normalizeQuestionQid('questions/kinematics/freeFall/')).toBe('kinematics/freeFall');
    expect(normalizeQuestionQid('/questions/q1/')).toBe('q1');
  });

  it('allows only read-only public static asset paths', () => {
    expect(isPublicPreviewAssetPath('GET', '/assets/build/question.js')).toBe(true);
    expect(isPublicPreviewAssetPath('HEAD', '/pl/static/elements/pl-figure.css')).toBe(true);
    expect(isPublicPreviewAssetPath('GET', '/cdn-assets/build/app.css', '/cdn-assets')).toBe(true);
    expect(isPublicPreviewAssetPath('POST', '/assets/build/question.js')).toBe(false);
    expect(isPublicPreviewAssetPath('GET', '/pl/course/1/settings')).toBe(false);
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
        '/pl/course/10/course_agent/tools/cacheableElements/abc123/my-el/my-el.js',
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
    expect(isAllowedCoursePreviewPath('10', 'GET', '/pl/course/10/question/4/settings')).toBe(
      false,
    );
  });

  it('rewrites same-origin redirects onto http://preview.internal', () => {
    const redirected = rewritePreviewRedirect(
      new Response(null, {
        status: 302,
        headers: {
          Location: '/pl/course/1/course_agent/tools/question/4/preview?variant_id=8',
        },
      }),
      'https://us.prairielearn.com',
    );
    expect(redirected.headers.get('Location')).toBe(
      'http://preview.internal/pl/course/1/course_agent/tools/question/4/preview?variant_id=8',
    );

    const external = rewritePreviewRedirect(
      new Response(null, {
        status: 302,
        headers: { Location: 'https://evil.example/phish' },
      }),
      'https://us.prairielearn.com',
    );
    expect(external.headers.get('Location')).toBe('https://evil.example/phish');
  });

  it('returns preview URL, unsaved-checkout notice, and lint diagnostics', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      Response.json({
        questionId: '42',
        qid: 'addVectors',
        title: 'Add two vectors',
        previewPath: '/pl/course/1/course_agent/tools/question/42/preview',
        assetsPrefix: '/custom-assets',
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
    );
    const onAssetsPrefix = vi.fn(async () => {});
    const sandbox = {
      hasUnsavedPathChanges: vi.fn(async () => true),
    } as unknown as DurableObjectStub<CourseSandbox>;

    try {
      const reply = await previewQuestion({
        context: {
          plUrl: 'https://pl.test',
          serviceToken: 'tok',
          conversationId: 'conv-1',
          courseId: '1',
        },
        sandbox,
        source: { type: 'local', archiveKey: 'k', directory: '.' },
        question: 'questions/addVectors/',
        onAssetsPrefix,
      });

      expect(reply.success).toBe(true);
      expect(reply.text).toContain(
        'Preview URL: http://preview.internal/pl/course/1/course_agent/tools/question/42/preview',
      );
      expect(reply.text).toContain('has unsaved edits in your checkout');
      expect(reply.text).toContain('Sync warnings:\nUnused tag');
      expect(reply.text).toContain('line 5:3 [warning] Use pl-figure instead of img.');
      expect(onAssetsPrefix).toHaveBeenCalledWith('/custom-assets');
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
