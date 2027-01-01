import { assert, describe, it } from 'vitest';

import { withConfig } from '../tests/utils/config.js';

import { classifySandboxRequestHost } from './sandbox-hosts.js';

function classify(host: string) {
  return classifySandboxRequestHost({ headers: { host } });
}

describe('classifySandboxRequestHost', () => {
  it('recognizes workspaces and questions on a shared base domain', async () => {
    const config = {
      workspaceSandboxBaseDomain: 'content.test',
      questionSandboxBaseDomain: 'content.test',
    };
    await withConfig(config, () => {
      assert.deepEqual(classify('w12.content.test'), { type: 'workspace', workspaceId: '12' });
      assert.deepEqual(classify('V12.content.test.:443'), { type: 'question', variantId: '12' });
      for (const host of [
        'content.test',
        'x12.content.test',
        'v1.w2.content.test',
        'v.content.test',
      ]) {
        assert.deepEqual(classify(host), { type: 'invalid-sandbox-host' });
      }
      assert.deepEqual(classify('evilcontent.test'), { type: 'not-sandbox' });
    });
  });

  it('accepts each kind of host only on its own base domain', async () => {
    const config = {
      workspaceSandboxBaseDomain: 'content.test',
      questionSandboxBaseDomain: 'q.content.test',
    };
    await withConfig(config, () => {
      assert.deepEqual(classify('v12.q.content.test'), { type: 'question', variantId: '12' });
      assert.deepEqual(classify('w12.q.content.test'), { type: 'invalid-sandbox-host' });
      assert.deepEqual(classify('v12.content.test'), { type: 'invalid-sandbox-host' });
    });
  });
});
