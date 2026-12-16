import { afterEach, describe, expect, it, vi } from 'vitest';

import { closePrintRenderer, getPrintRenderer } from '../../../lib/printing/index.js';
import { PrintRenderer } from '../../../lib/printing/print-renderer.js';

import { closeAiGradingRenderer, renderForAiGrading } from './ai-grading-renderer.js';

const options = { url: 'http://localhost/render', html: '' };
const output = { label: 'test', produce: async () => 'rendered' };

afterEach(async () => {
  await closeAiGradingRenderer();
  await closePrintRenderer();
  vi.restoreAllMocks();
});

describe('AI grading render admission', () => {
  it('serializes grading without occupying the printing renderer', async () => {
    let finish!: () => void;
    const blocked = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const renders = vi.spyOn(PrintRenderer.prototype, 'render');
    renders.mockImplementationOnce(async () => {
      await blocked;
      return 'first';
    });
    renders.mockResolvedValue('rendered');

    const first = renderForAiGrading(options, output);
    const second = renderForAiGrading(options, output);
    await vi.waitFor(() => expect(renders).toHaveBeenCalledTimes(1));
    try {
      const printingRenderer = getPrintRenderer();
      expect(renders.mock.contexts[0]).not.toBe(printingRenderer);
      await expect(printingRenderer.render(options, output)).resolves.toBe('rendered');
      expect(renders).toHaveBeenCalledTimes(2);
    } finally {
      finish();
    }
    await expect(first).resolves.toBe('first');
    await expect(second).resolves.toBe('rendered');
    expect(renders.mock.contexts[2]).toBe(renders.mock.contexts[0]);
  });

  it('rejects waiting grading work on shutdown', async () => {
    let finish!: () => void;
    const blocked = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const renders = vi.spyOn(PrintRenderer.prototype, 'render').mockImplementationOnce(async () => {
      await blocked;
      return 'first';
    });
    const first = renderForAiGrading(options, output);
    const waiting = renderForAiGrading(options, output).catch((error: unknown) => error);
    await vi.waitFor(() => expect(renders).toHaveBeenCalledTimes(1));
    try {
      await closeAiGradingRenderer();
      await expect(waiting).resolves.toEqual(new Error('The AI grading renderer has been closed'));
      expect(renders).toHaveBeenCalledTimes(1);
    } finally {
      finish();
      await first;
    }
  });
});
