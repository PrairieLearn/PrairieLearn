import { afterEach, describe, expect, it, vi } from 'vitest';

import type { CourseSandbox } from '../sandbox/sandbox.js';

import { migrateAssessmentAllowAccess } from './assessment-allow-access-migration.js';

const context = {
  plUrl: 'http://pl.test',
  serviceToken: 'token',
  conversationId: 'conversation',
  courseId: '12',
};

const PATH = 'courseInstances/Sp27/assessments/hw1/infoAssessment.json';
const LEGACY = '{"type":"Homework","allowAccess":[{"credit":100}]}';
const request = { path: PATH, fallback_release_date: '2027-01-11T00:00:00' };

afterEach(() => {
  vi.unstubAllGlobals();
});

function fakeSandbox() {
  const files = new Map([[PATH, LEGACY]]);
  const stub = {
    readCourseFile: vi.fn(async (path: string) => files.get(path)!),
    writeCourseFile: vi.fn(async (path: string, contents: string) => {
      files.set(path, contents);
    }),
  };
  return { stub: stub as unknown as DurableObjectStub<CourseSandbox>, files };
}

describe('migrate_assessment_allow_access', () => {
  it('converts the file with PrairieLearn and passes on its notes', async () => {
    const converted = '{\n  "type": "Homework",\n  "accessControl": []\n}\n';
    const fetch = vi.fn(async () =>
      Response.json({
        infoAssessment: converted,
        errors: [],
        notes: ['UID-based rules excluded.'],
      }),
    );
    vi.stubGlobal('fetch', fetch);
    const sandbox = fakeSandbox();

    const reply = await migrateAssessmentAllowAccess({
      ...context,
      sandbox: sandbox.stub,
      request,
    });

    expect(fetch).toHaveBeenCalledWith(
      new URL('http://pl.test/pl/course/12/course_agent/data/assessment_allow_access_migration'),
      expect.objectContaining({
        method: 'POST',
        headers: {
          Authorization: 'Bearer token',
          'X-Course-Agent-Conversation': 'conversation',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          infoAssessment: LEGACY,
          fallbackReleaseDate: '2027-01-11T00:00:00',
        }),
      }),
    );
    expect(sandbox.files.get(PATH)).toBe(converted);
    expect(reply).toEqual({
      success: true,
      text: `Replaced allowAccess with accessControl in ${PATH}.\nNotes:\n- UID-based rules excluded.`,
    });
  });

  it('leaves the file unchanged and gives the reasons when the rules cannot be converted', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          infoAssessment: null,
          errors: ['Credit must be non-increasing over time.'],
          notes: [],
        }),
      ),
    );
    const sandbox = fakeSandbox();

    const reply = await migrateAssessmentAllowAccess({
      ...context,
      sandbox: sandbox.stub,
      request,
    });

    expect(sandbox.files.get(PATH)).toBe(LEGACY);
    expect(reply).toEqual({
      success: false,
      text: `${PATH} was not changed: PrairieLearn cannot convert its allowAccess rules automatically.\nErrors:\n- Credit must be non-increasing over time.`,
    });
  });

  it('reports PrairieLearn’s explanation of a bad request', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json(
          { message: 'The assessment has no allowAccess rules to migrate.' },
          { status: 400 },
        ),
      ),
    );
    const sandbox = fakeSandbox();

    const reply = await migrateAssessmentAllowAccess({
      ...context,
      sandbox: sandbox.stub,
      request,
    });

    expect(sandbox.stub.writeCourseFile).not.toHaveBeenCalled();
    expect(reply).toEqual({
      success: false,
      text: '400: The assessment has no allowAccess rules to migrate.',
    });
  });
});
