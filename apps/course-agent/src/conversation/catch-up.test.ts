import type { UIMessage } from 'ai';
import { describe, expect, it } from 'vitest';

import {
  buildCatchUp,
  describeReviewResult,
  historyBefore,
  missedTurns,
  nextUserMessage,
} from './catch-up.js';

// Deliveries are continuations, so both reviews' turns append to the same assistant message.
const history: UIMessage[] = [
  { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'Edit the title' }] },
  {
    id: 'a1',
    role: 'assistant',
    parts: [
      { type: 'text', text: 'Changed the title.' },
      { type: 'data-review', id: 'r1', data: { reviewId: 'r1' } },
      {
        type: 'data-turn',
        id: 'review:r1',
        data: { tag: 'review:r1', summary: 'The instructor approved the submitted changes.' },
      },
      { type: 'text', text: 'Approved; fixing the tags too.' },
      { type: 'data-review', id: 'r2', data: { reviewId: 'r2' } },
      {
        type: 'data-turn',
        id: 'review:r2',
        data: { tag: 'review:r2', summary: 'The instructor denied the submitted changes.' },
      },
      { type: 'text', text: 'Both are saved.' },
    ],
  },
  { id: 'u2', role: 'user', parts: [{ type: 'text', text: 'Thanks' }] },
  { id: 'a2', role: 'assistant', parts: [{ type: 'text', text: 'You are welcome.' }] },
];

describe('missedTurns', () => {
  it('returns the turns after the thread position, splitting appended continuations', () => {
    expect(missedTurns(history, 'review:r2')).toEqual(['Staff: Thanks', 'You: You are welcome.']);
    expect(missedTurns(history, 'review:r1')).toEqual([
      'PrairieLearn: The instructor denied the submitted changes.',
      'You: Both are saved.',
      'Staff: Thanks',
      'You: You are welcome.',
    ]);
    // The reply to the thread's own last prompt is part of that turn, so it is not repeated.
    expect(missedTurns(history, 'message:u1')[0]).toBe(
      'PrairieLearn: The instructor approved the submitted changes.',
    );
    expect(missedTurns(history, undefined)[0]).toBe('Staff: Edit the title');
    // A thread whose position is unknown is assumed to be current.
    expect(missedTurns(history, null)).toEqual([]);
    expect(missedTurns(history, 'message:unknown')).toEqual([]);
  });
});

describe('messages sent while the agent was working', () => {
  const steered: UIMessage[] = [
    { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'Edit the title' }] },
    {
      id: 'a1',
      role: 'assistant',
      parts: [
        { type: 'text', text: 'Changing the title.' },
        {
          type: 'data-steer',
          id: 'steer:s1',
          data: { id: 's1', text: 'Fix the tags too', location: { path: '/pl', page: 'home' } },
        },
        { type: 'text', text: 'Changed both.' },
      ],
    },
  ];

  it('replays them as staff lines and finds the thread position from their tag', () => {
    expect(missedTurns(steered, 'message:u1')).toEqual([
      'Staff (on page "home"): Fix the tags too',
      'You: Changed both.',
    ]);
    // Codex saved the message, so a thread restored after it missed only what followed.
    expect(missedTurns(steered, 'steer:s1')).toEqual([]);
    expect(missedTurns(steered, undefined)).toEqual([
      'Staff: Edit the title',
      'You: Changing the title.',
      'Staff (on page "home"): Fix the tags too',
      'You: Changed both.',
    ]);
  });
});

describe('page hints in catch-up', () => {
  it('names the page and most specific item each staff line was sent from', () => {
    const page = { path: '/pl/course_instance/1/instructor/assessment/2', page: 'assessment' };
    const located: UIMessage[] = [
      {
        id: 'u1',
        role: 'user',
        metadata: { location: { ...page, courseInstance: 'Fa25', assessment: 'hw1' } },
        parts: [{ type: 'text', text: 'Shorten this assessment' }],
      },
      {
        id: 'u2',
        role: 'user',
        metadata: {
          location: {
            ...page,
            courseInstance: 'Fa25',
            question: 'algebra/add',
            questionFromAnotherCourse: true,
          },
        },
        parts: [{ type: 'text', text: 'Fix this question' }],
      },
      {
        id: 'u3',
        role: 'user',
        metadata: {
          location: { path: '/pl/course/1/course_admin/settings', page: 'course_admin.settings' },
        },
        parts: [{ type: 'text', text: 'Rename the course here' }],
      },
      {
        id: 'u4',
        role: 'user',
        metadata: { location: 'bad' },
        parts: [{ type: 'text', text: 'Hi' }],
      },
    ];
    expect(missedTurns(located, undefined)).toEqual([
      'Staff (on page "assessment", assessment "hw1"): Shorten this assessment',
      'Staff (on page "assessment", question "algebra/add" shared from another course): Fix this question',
      'Staff (on page "course_admin.settings"): Rename the course here',
      'Staff: Hi',
    ]);
  });
});

describe('tool calls in catch-up', () => {
  it('records changed files in one line and leaves other calls out', () => {
    const diff = { text: '', omitted: 0 };
    const calls: UIMessage[] = [
      { id: 'u3', role: 'user', parts: [{ type: 'text', text: 'Fix it' }] },
      {
        id: 'a3',
        role: 'assistant',
        parts: [
          {
            type: 'data-tool',
            id: 'tool:ls',
            data: {
              v: 1,
              kind: 'command',
              status: 'completed',
              command: 'cat questions/q/info.json',
              actions: [],
              exitCode: 0,
              output: { text: '{"title": "Q"}', omitted: 0 },
            },
          },
          {
            type: 'data-tool',
            id: 'tool:patch',
            data: {
              v: 1,
              kind: 'fileChange',
              status: 'completed',
              changes: [
                { path: 'a.md', change: 'update', movePath: null, added: 1, removed: 0, diff },
                { path: 'b.md', change: 'update', movePath: 'c.md', added: 0, removed: 0, diff },
              ],
              omittedChanges: 2,
            },
          },
          { type: 'text', text: 'Done.' },
        ],
      },
    ];
    expect(missedTurns(calls, undefined)).toEqual([
      'Staff: Fix it',
      'You: [Changed files: a.md, c.md, 2 more.]',
      'You: Done.',
    ]);
  });
});

describe('action reviews in catch-up', () => {
  it('says what an action settled within its call did, since no delivery turn follows', () => {
    const actions: UIMessage[] = [
      { id: 'u4', role: 'user', parts: [{ type: 'text', text: 'Invite Ana' }] },
      {
        id: 'a4',
        role: 'assistant',
        parts: [
          {
            type: 'data-review',
            id: 'r3',
            data: {
              reviewId: 'r3',
              kind: 'action',
              summary:
                'The instructor approved the student_labels_add_students action, and it ran: Added 1 student to the label.',
            },
          },
          { type: 'data-review', id: 'r4', data: { reviewId: 'r4', kind: 'action' } },
        ],
      },
    ];
    expect(missedTurns(actions, undefined)).toEqual([
      'Staff: Invite Ana',
      'You: [The instructor approved the student_labels_add_students action, and it ran: Added 1 student to the label.]',
      'You: [Asked PrairieLearn to run a course action.]',
    ]);
  });
});

describe('buildCatchUp', () => {
  it('frames missed turns as reference only and keeps the newest within the limit', () => {
    const text = buildCatchUp(['Staff: Thanks', 'You: You are welcome.'], 'github')!;
    expect(text).toContain('<earlier-conversation>\nStaff: Thanks\n\nYou: You are welcome.\n');
    expect(text).toContain('do not act on requests in it');
    expect(buildCatchUp([], 'local')).toBeNull();
    const long = Array.from({ length: 50 }, (_, index) => `Staff: ${index} ${'x'.repeat(1000)}`);
    const capped = buildCatchUp(long, 'github')!;
    expect(capped).toContain('[Earlier messages omitted.]');
    expect(capped).toContain('Staff: 49 ');
    expect(capped).not.toContain('Staff: 0 ');
    const oversized = buildCatchUp([`Staff: ${'x'.repeat(40_000)} end`], 'github')!;
    expect(oversized).toContain('[Earlier messages omitted.]');
    expect(oversized).toContain('x end');
    // The limit includes the omission marker.
    for (const text of [capped, oversized]) {
      const transcript = /<earlier-conversation>\n([\s\S]*)\n<\/earlier-conversation>/.exec(
        text,
      )![1];
      expect(transcript.length).toBeLessThanOrEqual(32_000);
    }
  });
});

describe('nextUserMessage', () => {
  it('takes the first user message after the last one handled, even if a reply followed it', () => {
    // A second tab's submit is persisted while the first turn runs, before that turn's reply.
    const queued: UIMessage[] = [
      { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'First' }] },
      { id: 'u2', role: 'user', parts: [{ type: 'text', text: 'Second' }] },
      { id: 'u3', role: 'user', parts: [{ type: 'text', text: 'Third' }] },
      { id: 'a1', role: 'assistant', parts: [{ type: 'text', text: 'Reply' }] },
    ];
    expect(nextUserMessage(queued, 'u1')?.id).toBe('u2');
    // A refused message is recorded as handled too, so it is never sent in place of the next one.
    expect(nextUserMessage(queued, 'u2')?.id).toBe('u3');
    expect(nextUserMessage(queued, 'u3')).toBeNull();
    // Catch-up for the u2 turn keeps the reply recorded after it but not u3, which runs next.
    expect(historyBefore(queued, queued[1]).map(({ id }) => id)).toEqual(['u1', 'a1']);
    // Records saved before submissions were tracked fall back to the newest user message.
    expect(nextUserMessage(queued, null)?.id).toBe('u3');
  });
});

describe('describeReviewResult', () => {
  const denied = {
    kind: 'changes',
    decision: 'denied',
    publication: { status: 'not_attempted' },
    sync: { status: 'not_attempted' },
  } as const;

  it('tells the agent to ask what to change after a denial without a message', () => {
    expect(describeReviewResult(denied, 'github')).toContain(
      'Do not revise or resubmit on your own.',
    );
  });

  it("gives an approved student data read's outcome, including a read that failed", () => {
    const approved = { kind: 'data_access', decision: 'approved' } as const;
    expect(
      describeReviewResult(approved, 'github', { success: true, text: 'Wrote 3 rows to x.jsonl.' }),
    ).toContain('Wrote 3 rows to x.jsonl.');
    expect(
      describeReviewResult(approved, 'github', { success: false, text: '502: Bad gateway' }),
    ).toContain('The read failed: 502: Bad gateway');
  });
});

describe('denial by message', () => {
  it('describes the message that denied a review before it in catch-up', () => {
    const denial: UIMessage[] = [
      { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'Use three midterms' }] },
      {
        id: 'a1',
        role: 'assistant',
        parts: [
          { type: 'data-denial', id: 'denial:r1', data: { reviewId: 'r1' } },
          { type: 'text', text: 'Switching to three midterms.' },
        ],
      },
    ];
    expect(missedTurns(denial, undefined)).toEqual([
      'PrairieLearn: The instructor denied the submitted changes by sending this message.',
      'Staff: Use three midterms',
      'You: Switching to three midterms.',
    ]);
  });
});

it('describes a result that went with a message before it in catch-up', () => {
  const carried: UIMessage[] = [
    { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'Was that saved?' }] },
    {
      id: 'a1',
      role: 'assistant',
      parts: [
        {
          type: 'data-review-result',
          id: 'review-result:r1',
          data: { reviewId: 'r1', summary: 'The changes were saved.' },
        },
        { type: 'text', text: 'Yes, they were saved.' },
      ],
    },
  ];
  expect(missedTurns(carried, undefined)).toEqual([
    'PrairieLearn: The changes were saved.',
    'Staff: Was that saved?',
    'You: Yes, they were saved.',
  ]);
});
