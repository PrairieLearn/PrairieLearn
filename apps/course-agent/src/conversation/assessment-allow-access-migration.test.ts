import { afterEach, describe, expect, it, vi } from 'vitest';

import { migrateAssessmentAllowAccess } from './assessment-allow-access-migration.js';

const context = {
  plUrl: 'http://pl.test',
  serviceToken: 'token',
  conversationId: 'conversation',
  courseId: '12',
};

const request = {
  allowAccess: [{ credit: 100 }],
  fallbackReleaseDate: '2027-01-11T00:00:00',
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('migrate_assessment_allow_access', () => {
  it('sends the rules to PrairieLearn and gives the model the converted accessControl', async () => {
    const fetch = vi.fn(async () =>
      Response.json({
        accessControl: [{ dateControl: { release: { date: '2027-01-11T00:00:00' } } }],
        errors: [],
        notes: ['UID-based rules excluded.'],
      }),
    );
    vi.stubGlobal('fetch', fetch);

    const reply = await migrateAssessmentAllowAccess({ ...context, request });

    expect(fetch).toHaveBeenCalledWith(
      new URL('http://pl.test/pl/course/12/course_agent/data/assessment_allow_access_migration'),
      expect.objectContaining({
        method: 'POST',
        headers: {
          Authorization: 'Bearer token',
          'X-Course-Agent-Conversation': 'conversation',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(request),
      }),
    );
    expect(reply.success).toBe(true);
    expect(reply.text).toContain('"date": "2027-01-11T00:00:00"');
    expect(reply.text).toContain('- UID-based rules excluded.');
  });

  it('gives the reasons when the rules cannot be converted', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          accessControl: null,
          errors: ['Credit must be non-increasing over time.'],
          notes: [],
        }),
      ),
    );

    const reply = await migrateAssessmentAllowAccess({ ...context, request });

    expect(reply).toEqual({
      success: false,
      text: 'PrairieLearn cannot convert these allowAccess rules automatically.\nErrors:\n- Credit must be non-increasing over time.',
    });
  });
});
