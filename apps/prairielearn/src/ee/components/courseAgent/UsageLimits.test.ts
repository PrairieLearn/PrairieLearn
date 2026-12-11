import { describe, expect, it } from 'vitest';

import { summarizeUsageLimit, summarizeUsageLimits } from './UsageLimits.js';

const NOW = Date.UTC(2026, 11, 11, 12, 0, 0);
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

describe('summarizeUsageLimit', () => {
  it('formats sub-percent, floored near-limit, and over-limit usage accurately', () => {
    const resetsAt = new Date(NOW + 2 * HOUR);
    expect(summarizeUsageLimit({ window: 'session', used: 0, resetsAt }, NOW)).toMatchObject({
      percent: 0,
      percentText: '0%',
      status: 'normal',
    });
    expect(summarizeUsageLimit({ window: 'session', used: 0.004, resetsAt }, NOW)).toMatchObject({
      percent: 0,
      percentText: '<1%',
      status: 'normal',
    });
    expect(summarizeUsageLimit({ window: 'session', used: 0.74, resetsAt }, NOW)).toMatchObject({
      percent: 74,
      percentText: '74%',
      status: 'normal',
    });
    expect(summarizeUsageLimit({ window: 'session', used: 0.75, resetsAt }, NOW)).toMatchObject({
      percent: 75,
      percentText: '75%',
      status: 'warning',
    });
    expect(summarizeUsageLimit({ window: 'session', used: 0.996, resetsAt }, NOW)).toMatchObject({
      percent: 99,
      percentText: '99%',
      status: 'warning',
    });
    expect(summarizeUsageLimit({ window: 'session', used: 1.12, resetsAt }, NOW)).toMatchObject({
      percent: 100,
      percentText: '100%',
      status: 'reached',
    });
  });

  it('resets expired windows to zero', () => {
    const expired = new Date(NOW - 1000);
    expect(summarizeUsageLimit({ window: 'session', used: 1.05, resetsAt: expired }, NOW)).toEqual({
      window: 'session',
      effectiveUsed: 0,
      percent: 0,
      percentText: '0%',
      remainingMs: 0,
      status: 'normal',
    });
  });
});

describe('summarizeUsageLimits', () => {
  it('picks the higher-used window when neither limit is reached', () => {
    const { primary } = summarizeUsageLimits(
      [
        { window: 'session', used: 0.15, resetsAt: new Date(NOW + 2 * HOUR) },
        { window: 'week', used: 0.85, resetsAt: new Date(NOW + 3 * DAY) },
      ],
      NOW,
    );
    expect(primary?.window).toBe('week');
    expect(primary?.status).toBe('warning');
  });

  it('picks the later reset when both limits are reached', () => {
    const { primary } = summarizeUsageLimits(
      [
        { window: 'session', used: 1.2, resetsAt: new Date(NOW + 2 * HOUR) },
        { window: 'week', used: 1.01, resetsAt: new Date(NOW + 3 * DAY) },
      ],
      NOW,
    );
    expect(primary?.window).toBe('week');
    expect(primary?.status).toBe('reached');
  });

  it('falls back to the remaining active window once a reached window expires', () => {
    const { primary } = summarizeUsageLimits(
      [
        { window: 'session', used: 1.1, resetsAt: new Date(NOW - 1000) },
        { window: 'week', used: 0.45, resetsAt: new Date(NOW + 2 * DAY) },
      ],
      NOW,
    );
    expect(primary?.window).toBe('week');
    expect(primary?.percent).toBe(45);
    expect(primary?.status).toBe('normal');
  });
});
