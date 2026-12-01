import * as z from 'zod/v4';

import { booleanFormat, integerFormat } from '../helpers.js';
import type { ElementSchemaModule } from '../types.js';

const plAudioPlayerAttributesSchema = z
  .object({
    'allow-muting': z.enum(['auto', 'true', 'false']).optional(),
    'allow-overlapping-playback': booleanFormat().optional(),
    'allow-pause': booleanFormat().optional(),
    'allow-seeking': z.enum(['auto', 'true', 'false']).optional(),
    directory: z.enum(['clientFilesQuestion', 'clientFilesCourse']).optional(),
    extensions: z.string().optional(),
    'file-name': z.string().optional(),
    'max-plays': integerFormat().optional(),
    'player-name': z.string().regex(/^[A-Za-z][A-Za-z0-9_-]*$/),
    randomize: booleanFormat().optional(),
    'show-remaining': booleanFormat().optional(),
    'source-directory': z.string().optional(),
    url: z.string().optional(),
  })
  .strict();

export const element: ElementSchemaModule = {
  tag: 'pl-audio-player',
  schema: z.toJSONSchema(plAudioPlayerAttributesSchema, { target: 'draft-04' }),
};
