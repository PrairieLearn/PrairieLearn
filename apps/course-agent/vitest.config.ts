import agents from 'agents/vite';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  define: { LOCAL_PREVIEW_BROWSER: 'false' },
  // Oxc cannot lower standard decorators such as `@callable()` yet, so this adds a Babel transform
  // for them: https://github.com/oxc-project/oxc/issues/9170
  plugins: [agents()],
  // Match Workers' browser transport instead of JSON-RPC's Node streams in these tests.
  ssr: { resolve: { conditions: ['browser'] }, noExternal: ['vscode-jsonrpc'] },
  test: {
    name: 'course-agent',
    dir: `${import.meta.dirname}/src`,
  },
});
