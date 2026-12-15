import { z } from 'zod';

export const PreviewViewportSchema = z.enum(['compact', 'standard', 'wide']);
export type PreviewViewport = z.infer<typeof PreviewViewportSchema>;
export const PREVIEW_WIDTHS = { compact: 600, standard: 900, wide: 1200 } satisfies Record<
  PreviewViewport,
  number
>;
