import { expect, test } from 'vitest';

import { ImageConversionError, convertImageToPdf } from './image-to-pdf.js';

test('rejects SVG content independent of its filename', async () => {
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>');
  await expect(convertImageToPdf(svg)).rejects.toThrow(ImageConversionError);
});
