import { expect, test } from 'vitest';

import { prepareRichText } from './prepare-rich-text.js';

test('keeps readable content without passing submitted URLs or active markup to the viewer', () => {
  const content = prepareRichText(
    Buffer.from(
      '<a href="https://example.invalid">See figure</a><img alt="Graph" src="https://example.invalid/graph.png"><script>hidden</script>',
    ),
  );
  expect(content.text).toBe('See figure[Image: Graph]');
  expect(JSON.stringify(content)).not.toMatch(/example\.invalid|script|hidden/);
});
