import type { UIMessage } from 'ai';
import { describe, expect, it } from 'vitest';

import { planOf } from './Plan.js';

const steps = [{ text: 'Read the question', status: 'inProgress' as const }];

function assistant(parts: UIMessage['parts']): UIMessage {
  return { id: 'message', role: 'assistant', parts };
}

describe('planOf', () => {
  it('returns the running turn’s plan', () => {
    const message = assistant([
      { type: 'text', text: 'Starting.' },
      { type: 'data-plan', id: 'plan:turn', data: { v: 1, steps } },
      { type: 'text', text: 'Reading.' },
    ]);
    expect(planOf(message)).toEqual({ v: 1, steps });
  });

  it('hides a plan once its turn has ended', () => {
    const message = assistant([
      { type: 'data-plan', id: 'plan:turn', data: { v: 1, steps, ended: true } },
    ]);
    expect(planOf(message)).toBeNull();
  });

  it('hides an earlier turn’s plan when a later turn continues the message', () => {
    const message = assistant([
      { type: 'data-plan', id: 'plan:turn', data: { v: 1, steps } },
      { type: 'data-turn', id: 'review:1', data: { tag: 'review:1' } },
    ]);
    expect(planOf(message)).toBeNull();
  });
});
