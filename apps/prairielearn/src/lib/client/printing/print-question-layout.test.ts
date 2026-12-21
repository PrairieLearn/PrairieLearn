import { describe, expect, it } from 'vitest';

import { planPrintQuestionPages } from './print-question-layout.js';

describe('planPrintQuestionPages', () => {
  it('starts a requested zone on a fresh page without adding blank pages', () => {
    const pages = planPrintQuestionPages({
      pageHeight: 900,
      questions: [
        { id: '1', naturalHeight: 100, blockSize: 'auto', breakBefore: true },
        { id: '2', naturalHeight: 100, blockSize: 'auto' },
        { id: '3', naturalHeight: 100, blockSize: 'auto', breakBefore: true },
        { id: '4', naturalHeight: 100, blockSize: 'auto' },
      ],
    });

    expect(pages.map((page) => page.questions.map((question) => question.id))).toEqual([
      ['1', '2'],
      ['3', '4'],
    ]);
  });

  it('packs sequential automatic questions onto the same page when they fit', () => {
    const pages = planPrintQuestionPages({
      pageHeight: 900,
      questions: [
        { id: 'Question 1', naturalHeight: 200, blockSize: 'auto' },
        { id: 'Question 2', naturalHeight: 300, blockSize: 'auto' },
        { id: 'Question 3', naturalHeight: 400, blockSize: 'auto' },
      ],
    });

    expect(pages).toMatchObject([
      {
        reservedHeight: 900,
        canSpanPages: false,
        questions: [{ id: 'Question 1' }, { id: 'Question 2' }, { id: 'Question 3' }],
      },
    ]);
  });

  it('moves the next automatic question to a new page when needed', () => {
    const pages = planPrintQuestionPages({
      pageHeight: 900,
      questions: [
        { id: 'Question 1', naturalHeight: 500, blockSize: 'auto' },
        { id: 'Question 2', naturalHeight: 500, blockSize: 'auto' },
      ],
    });

    expect(pages.map((page) => page.questions.map((question) => question.id))).toEqual([
      ['Question 1'],
      ['Question 2'],
    ]);
  });

  it('reserves exact page fractions for explicit block sizes', () => {
    const pages = planPrintQuestionPages({
      pageHeight: 900,
      questions: [
        { id: 'Question 1', naturalHeight: 100, blockSize: 'third' },
        { id: 'Question 2', naturalHeight: 200, blockSize: 'half' },
        { id: 'Question 3', naturalHeight: 100, blockSize: 'third' },
      ],
    });

    expect(pages).toHaveLength(2);
    expect(pages[0].questions.map((question) => question.reservedHeight)).toEqual([300, 450]);
    expect(pages[1].questions[0].reservedHeight).toBe(300);
  });

  it('allows three one-third blocks to share a page without rounding overflow', () => {
    const pages = planPrintQuestionPages({
      pageHeight: 937.92,
      questions: [1, 2, 3].map((questionNumber) => ({
        id: `Question ${questionNumber}`,
        naturalHeight: 100,
        blockSize: 'third' as const,
      })),
    });

    expect(pages).toHaveLength(1);
    expect(pages[0].questions).toHaveLength(3);
  });

  it('moves a question past a full requested block when its content needs more space', () => {
    const pages = planPrintQuestionPages({
      pageHeight: 900,
      questions: [
        { id: 'Question 1', naturalHeight: 400, blockSize: 'half' },
        { id: 'Question 2', naturalHeight: 501, blockSize: 'half' },
      ],
    });

    expect(pages.map((page) => page.questions.map((question) => question.id))).toEqual([
      ['Question 1'],
      ['Question 2'],
    ]);
    expect(pages.map((page) => page.reservedHeight)).toEqual([450, 501]);
    expect(pages.map((page) => page.canSpanPages)).toEqual([false, false]);
  });

  it('allows an explicit block to flow when its content exceeds a page', () => {
    const pages = planPrintQuestionPages({
      pageHeight: 900,
      questions: [{ id: 'Question 1', naturalHeight: 1_000, blockSize: 'half' }],
    });

    expect(pages[0]).toMatchObject({
      reservedHeight: 1_000,
      canSpanPages: true,
      questions: [{ reservedHeight: 1_000, canSpanPages: true }],
    });
  });

  it('isolates an oversized question so subpart page breaks cannot split adjacent questions', () => {
    const pages = planPrintQuestionPages({
      pageHeight: 900,
      questions: [
        { id: 'Question 1', naturalHeight: 200, blockSize: 'auto' },
        { id: 'Question 2', naturalHeight: 1_000, blockSize: 'auto' },
        { id: 'Question 3', naturalHeight: 200, blockSize: 'auto' },
      ],
    });

    expect(pages.map((page) => page.questions.map((question) => question.id))).toEqual([
      ['Question 1'],
      ['Question 2'],
      ['Question 3'],
    ]);
    expect(pages.map((page) => page.canSpanPages)).toEqual([false, true, false]);
  });
});
