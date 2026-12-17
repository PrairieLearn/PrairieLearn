import path from 'node:path';

import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';

import type { ChangesReview } from '@prairielearn/course-agent-types';
import { HttpStatusError } from '@prairielearn/error';

import type { Course, CourseAgentConversation, User } from '../../../lib/db-types.js';
import { FileDeleteEditor, FileUploadEditor, type MultiEditor } from '../../../lib/editors.js';
import { getOptionalJobSequence } from '../../../lib/server-jobs.js';
import type { JobSequenceWithTokens } from '../../../lib/server-jobs.types.js';
import {
  insertCoursePermissionsByUserUid,
  updateCoursePermissionsRole,
} from '../../../models/course-permissions.js';
import { selectCourseById, updateCourseColumn } from '../../../models/course.js';
import * as helperCourse from '../../../tests/helperCourse.js';
import * as helperDb from '../../../tests/helperDb.js';
import { getOrCreateUser } from '../../../tests/utils/auth.js';
import { withConfig } from '../../../tests/utils/config.js';
import { insertCourseAgentConversation } from '../../models/course-agent-conversation.js';

import {
  applyReviewedChanges,
  getAppliedChanges,
  getReview,
  getReviewJobResult,
} from './apply-changes.js';
import { getCourseAgentReview } from './client.js';
import { createReviewDiff } from './review-diff.js';

// Other suites can load the real dependencies because Vitest disables module isolation.
vi.hoisted(() => vi.resetModules());

const { executeEditor, prepareJob } = vi.hoisted(() => ({
  executeEditor: vi.fn<MultiEditor['executeWithServerJob']>(),
  prepareJob: vi.fn<MultiEditor['prepareServerJob']>(),
}));
vi.mock('../../../lib/editors.js', () => ({
  FileUploadEditor: vi.fn(function () {}),
  FileDeleteEditor: vi.fn(function () {}),
  MultiEditor: vi.fn(
    class {
      prepareServerJob = prepareJob;
      executeWithServerJob = executeEditor;
    },
  ),
}));
vi.mock(import('../../../lib/server-jobs.js'), async (importOriginal) => ({
  ...(await importOriginal()),
  getOptionalJobSequence: vi.fn(),
}));
vi.mock('./client.js', () => ({
  getCourseAgentReview: vi.fn(),
}));
vi.mock('./review-diff.js', () => ({ createReviewDiff: vi.fn(async () => []) }));

const jobSequenceId = '1';
let course: Course;
let user: User;
let conversation: CourseAgentConversation;
let sequence: JobSequenceWithTokens;
let review: ChangesReview;

beforeAll(async () => {
  await helperDb.before();
  await helperCourse.syncCourse();
  for (const [columnName, value] of [
    ['repository', 'https://github.com/PrairieLearn/course.git'],
    ['branch', 'master'],
  ] as const) {
    await updateCourseColumn({ courseId: '1', columnName, value, authnUserId: '1' });
  }
  course = await selectCourseById('1');
  user = await getOrCreateUser({ uid: 'agent-owner@example.com', name: 'Owner', uin: 'owner' });
  await insertCoursePermissionsByUserUid({
    course_id: '1',
    uid: user.uid,
    course_role: 'Owner',
    authn_user_id: '1',
  });
  conversation = await insertCourseAgentConversation({
    course_id: '1',
    user_id: user.id,
    agent_conversation_id: crypto.randomUUID(),
    access_scope: { source: 'edit', administrator: false },
    title: 'Update question',
  });
});
afterAll(helperDb.after);

beforeEach(() => {
  vi.resetAllMocks();
  sequence = {
    id: jobSequenceId,
    type: 'sync',
    authn_user_id: user.id,
    jobs: [{ data: {}, status: 'Success', output: '', error_message: null }],
  } as JobSequenceWithTokens;
  // The agent service marks approved changes running before it asks PrairieLearn to save them.
  review = {
    id: crypto.randomUUID(),
    kind: 'changes',
    snapshot: {
      type: 'github',
      repository: 'PrairieLearn/course',
      branch: 'master',
      baseCommit: 'a'.repeat(40),
      additions: [{ path: 'question.html', contents: 'cmV2aWV3ZWQ=' }],
      deletions: [{ path: 'old.html' }],
    },
    autoApproved: false,
    running: true,
    result: null,
  };
  vi.mocked(getCourseAgentReview).mockImplementation(async (_, id) =>
    id === review.id ? review : null,
  );
  executeEditor.mockImplementation(async () => {
    sequence.jobs[0].data = { saveSucceeded: true, syncSucceeded: true };
  });
  vi.mocked(getOptionalJobSequence).mockResolvedValue(sequence);
  prepareJob.mockResolvedValue({
    jobSequenceId: sequence.id,
    execute: vi.fn(),
    executeUnsafe: vi.fn(),
    executeInBackground: vi.fn(),
  });
});

/** The agent service asks PrairieLearn to save the review's changes. */
function apply(mode: 'github' | 'local' = 'github') {
  return withConfig(
    {
      isEnterprise: true,
      devMode: mode === 'local',
      fileEditorUseGit: mode === 'github',
      courseAgentServiceUrl: 'http://agent.test',
      courseAgentServiceToken: ['token'],
      features: { 'course-agent': true },
    },
    () => applyReviewedChanges(conversation.agent_conversation_id, review.id),
  );
}

const modes = [
  { type: 'github', publication: { status: 'published' } },
  { type: 'local', publication: { status: 'saved_locally' } },
] as const;

it.each(modes)(
  'saves approved $type changes as the owner and reports the result once the job finishes',
  async (mode) => {
    if (mode.type === 'local') {
      const { additions, deletions } = review.snapshot!;
      review.snapshot = { type: 'local', additions, deletions };
    }
    await expect(apply(mode.type)).resolves.toEqual({ status: 'started', jobSequenceId });
    await vi.waitFor(() => expect(executeEditor).toHaveBeenCalledOnce());
    expect(FileUploadEditor).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        files: { [path.join(course.path, 'question.html')]: Buffer.from('reviewed') },
        locals: expect.objectContaining({ user: expect.objectContaining({ id: user.id }) }),
      }),
    );
    expect(FileDeleteEditor).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ deletePath: path.join(course.path, 'old.html') }),
    );
    await expect(
      getAppliedChanges(conversation.agent_conversation_id, jobSequenceId, mode.type),
    ).resolves.toEqual({
      status: 'finished',
      result: {
        decision: 'approved',
        publication: mode.publication,
        sync: { status: 'succeeded' },
      },
    });
  },
);

it.each(['Editor', 'Viewer'] as const)(
  'enforces %s permissions for a newly scoped save',
  async (role) => {
    const original = conversation;
    await updateCoursePermissionsRole({
      course_id: '1',
      user_id: user.id,
      course_role: role,
      authn_user_id: '1',
    });
    try {
      conversation = await insertCourseAgentConversation({
        course_id: '1',
        user_id: user.id,
        title: 'Change files',
        agent_conversation_id: crypto.randomUUID(),
        access_scope: { source: role === 'Editor' ? 'edit' : 'read', administrator: false },
      });
      expect((await apply()).status).toBe(role === 'Editor' ? 'started' : 'refused');
      expect(prepareJob).toHaveBeenCalledTimes(role === 'Editor' ? 1 : 0);
    } finally {
      conversation = original;
      await updateCoursePermissionsRole({
        course_id: '1',
        user_id: user.id,
        course_role: 'Owner',
        authn_user_id: '1',
      });
    }
  },
);

it('refuses an editable workspace after losing course editing access', async () => {
  await updateCoursePermissionsRole({
    course_id: '1',
    user_id: user.id,
    course_role: 'Viewer',
    authn_user_id: '1',
  });
  try {
    await expect(apply()).resolves.toMatchObject({ status: 'refused' });
  } finally {
    await updateCoursePermissionsRole({
      course_id: '1',
      user_id: user.id,
      course_role: 'Owner',
      authn_user_id: '1',
    });
  }
  expect(prepareJob).not.toHaveBeenCalled();
});

it('refuses changes for a branch that has changed since they were made', async () => {
  review.snapshot = {
    type: 'github',
    repository: 'PrairieLearn/course',
    branch: 'other',
    baseCommit: 'a'.repeat(40),
    additions: [],
    deletions: [{ path: 'old.html' }],
  };
  await expect(apply()).resolves.toEqual({
    status: 'refused',
    message: 'The course repository or branch changed. Start a new review.',
  });
  expect(prepareJob).not.toHaveBeenCalled();
});

it('saves only changes the agent service has marked approved', async () => {
  review.running = false;
  await expect(apply()).rejects.toThrow('not approved');
  expect(prepareJob).not.toHaveBeenCalled();
});

it('shows pending changes with their diff, and approved ones as decided while they save', async () => {
  review.running = false;
  vi.mocked(createReviewDiff).mockRejectedValueOnce(
    new HttpStatusError(400, 'Missing review base'),
  );
  await withConfig({ fileEditorUseGit: true }, async () => {
    expect(await getReview(course, conversation, review.id)).toEqual({
      status: 'pending',
      kind: 'changes',
      diff: { files: null, error: 'Missing review base' },
    });
    review.running = true;
    expect(await getReview(course, conversation, review.id)).toEqual({
      status: 'decided',
      kind: 'changes',
      autoApproved: false,
      result: null,
    });
  });
});

it('shows action reviews with their sentence and falls back to null for unknown actions', async () => {
  vi.mocked(getCourseAgentReview)
    .mockResolvedValueOnce({
      id: review.id,
      kind: 'action',
      action: 'close_issues',
      input: { issue_ids: ['12', '012'] },
      autoApproved: false,
      running: false,
      result: null,
    })
    .mockResolvedValueOnce({
      id: review.id,
      kind: 'action',
      action: 'unknown_action',
      input: {},
      autoApproved: false,
      running: false,
      result: null,
    });
  expect(await getReview(course, conversation, review.id)).toMatchObject({
    status: 'pending',
    kind: 'action',
    action: 'close_issues',
    sentence: 'Close issue #12',
    description: expect.any(String),
  });
  expect(await getReview(course, conversation, review.id)).toEqual({
    status: 'pending',
    kind: 'action',
    action: 'unknown_action',
    sentence: null,
    description: null,
    input: {},
  });
});

it('reports a save whose sync failed afterward', () => {
  sequence.jobs[0] = {
    ...sequence.jobs[0],
    status: 'Error',
    output: 'Invalid question configuration',
    data: { saveSucceeded: true },
  };
  expect(getReviewJobResult(sequence, 'github')).toEqual({
    decision: 'approved',
    publication: { status: 'published' },
    sync: { status: 'failed', error: 'Invalid question configuration' },
  });
});

it('settles a review whose save job was stopped before writing', () => {
  sequence.jobs[0] = { ...sequence.jobs[0], status: 'Stopped', output: 'Stopped by user' };
  expect(getReviewJobResult(sequence, 'github')).toEqual({
    decision: 'approved',
    publication: { status: 'failed', error: 'Stopped by user' },
    sync: { status: 'not_attempted' },
  });
});

it('reports an unknown outcome for a save job the abandoned-job sweeper ended', () => {
  // errorAbandonedJobs records an error message and leaves the flags the job held in memory unsaved.
  sequence.jobs[0] = {
    ...sequence.jobs[0],
    status: 'Error',
    output: null,
    error_message: 'Job abandoned by server',
  };
  expect(getReviewJobResult(sequence, 'github')).toEqual({
    decision: 'approved',
    publication: { status: 'unknown' },
    sync: { status: 'unknown' },
  });
});
