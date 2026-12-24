import { once } from 'node:events';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'path';

import express from 'express';
import fs from 'fs-extra';
import getPort from 'get-port';
import tmp from 'tmp-promise';
import { afterEach, assert, describe, it, vi } from 'vitest';

import {
  type CompiledAssetsOptions,
  build,
  close,
  compiledScriptPath,
  compiledStylesheetPath,
  handler,
  init,
} from './index.js';

async function testProject(options: CompiledAssetsOptions) {
  await tmp.withDir(
    async (dir) => {
      // macOS does weird things with symlinks in its tmp directories. Resolve
      // the real path so that our asset-building machinery doesn't get confused.
      const tmpDir = await fs.realpath(dir.path);

      const scriptsRoot = path.join(tmpDir, 'assets', 'scripts');
      await fs.ensureDir(scriptsRoot);

      const stylesRoot = path.join(tmpDir, 'assets', 'stylesheets');
      await fs.ensureDir(stylesRoot);

      const jsScriptPath = path.join(scriptsRoot, 'foo.js');
      await fs.writeFile(jsScriptPath, 'console.log("foo")');

      const tsScriptPath = path.join(scriptsRoot, 'bar.ts');
      await fs.writeFile(tsScriptPath, 'interface Foo {};\n\nconsole.log("bar")');

      const stylesPath = path.join(stylesRoot, 'baz.css');
      await fs.writeFile(stylesPath, 'body { color: red; }');

      await fs.copy(
        path.join(import.meta.dirname, 'test-fixtures/lazy-loading'),
        path.join(tmpDir, 'assets'),
      );

      if (!options.dev) {
        await build(path.join(tmpDir, 'assets'), path.join(tmpDir, 'public', 'build'));
      }

      await init({
        sourceDirectory: path.join(tmpDir, 'assets'),
        buildDirectory: path.join(tmpDir, 'public', 'build'),
        publicPath: '/build',
        ...options,
      });

      const port = await getPort();
      const app = express();
      app.use('/build', handler());
      const server = app.listen(port);

      try {
        const jsRes = await fetch(`http://localhost:${port}${compiledScriptPath('foo.js')}`);
        assert.isTrue(jsRes.ok);
        assert.match(await jsRes.text(), /console\.log\("foo"\)/);

        const cssRes = await fetch(`http://localhost:${port}${compiledStylesheetPath('baz.css')}`);
        assert.isTrue(cssRes.ok);
        const cssText = await cssRes.text();
        assert.match(cssText, /body\s*\{/);
        assert.match(cssText, /color:\s*red/);

        const moduleUrl = `http://localhost:${port}${compiledScriptPath('esm-bundles/main.js')}`;
        const moduleRes = await fetch(moduleUrl);
        assert.isTrue(moduleRes.ok);
        const lazyImport = /import\(["'`]([^"'`]+)["'`]\)/.exec(await moduleRes.text());
        assert.isNotNull(lazyImport);
        const lazyRes = await fetch(new URL(lazyImport[1], moduleUrl));
        assert.isTrue(lazyRes.ok);
        assert.include(await lazyRes.text(), 'lazy:');

        assert.throws(
          () => compiledScriptPath('nonexistent.js'),
          'Unknown scripts asset: nonexistent.js',
        );
        assert.throws(
          () => compiledStylesheetPath('nonexistent.css'),
          'Unknown stylesheets asset: nonexistent.css',
        );
      } finally {
        server.close();
      }
    },
    {
      unsafeCleanup: true,
    },
  );
}

async function testDevProxy(
  onUpstreamRequest: (req: IncomingMessage, res: ServerResponse) => void,
  checkResponse: (url: string, upstreamServer: http.Server) => Promise<void>,
) {
  await tmp.withDir(
    async (dir) => {
      await init({
        dev: true,
        sourceDirectory: path.join(import.meta.dirname, 'test-fixtures/lazy-loading'),
        buildDirectory: path.join(dir.path, 'build'),
      });

      const upstreamServer = http.createServer(onUpstreamRequest).listen(0, '127.0.0.1');
      await once(upstreamServer, 'listening');
      const upstreamPort = (upstreamServer.address() as AddressInfo).port;

      const app = express();
      app.use('/build', handler());
      const proxyServer = app.listen(0, '127.0.0.1');
      await once(proxyServer, 'listening');
      const proxyPort = (proxyServer.address() as AddressInfo).port;

      const originalRequest = http.request;
      const requestSpy = vi
        .spyOn(http, 'request')
        .mockImplementation((requestOptions, callback) =>
          originalRequest(
            { ...(requestOptions as http.RequestOptions), port: upstreamPort },
            callback as (res: IncomingMessage) => void,
          ),
        );

      try {
        await checkResponse(`http://127.0.0.1:${proxyPort}/build`, upstreamServer);
      } finally {
        requestSpy.mockRestore();
        proxyServer.closeAllConnections();
        upstreamServer.closeAllConnections();
        proxyServer.close();
        upstreamServer.close();
      }
    },
    { unsafeCleanup: true },
  );
}

describe('compiled-assets', () => {
  afterEach(async () => close());

  it('works in dev mode', async () => {
    await testProject({ dev: true });
  });

  it('works in prod mode', async () => {
    await testProject({ dev: false });
  });

  it('returns 504 when the upstream connection resets before headers', async () => {
    await testDevProxy(
      (req, res) => {
        if (req.url === '/reset') {
          res.destroy();
        } else {
          res.end('still usable');
        }
      },
      async (url) => {
        const resetResponse = await fetch(`${url}/reset`);
        assert.equal(resetResponse.status, 504);

        const successResponse = await fetch(`${url}/success`);
        assert.equal(successResponse.status, 200);
        assert.equal(await successResponse.text(), 'still usable');
      },
    );
  });

  it('returns 502 when the upstream connection is refused', async () => {
    await testDevProxy(
      (_req, res) => res.end('still usable'),
      async (url, upstreamServer) => {
        const successResponse = await fetch(`${url}/success`);
        assert.equal(successResponse.status, 200);
        assert.equal(await successResponse.text(), 'still usable');

        await new Promise<void>((resolve) => upstreamServer.close(() => resolve()));

        const refusedResponse = await fetch(`${url}/refused`);
        assert.equal(refusedResponse.status, 502);
      },
    );
  });

  it('destroys the browser response when the upstream resets after headers', async () => {
    let upstreamResponse: ServerResponse;
    await testDevProxy(
      (req, res) => {
        if (req.url === '/reset') {
          upstreamResponse = res;
          res.writeHead(200, { 'content-type': 'text/plain' });
          res.write('x');
        } else {
          res.end('still usable');
        }
      },
      async (url) => {
        const browserRequest = http.get(`${url}/reset`);
        const [browserResponse] = await once(browserRequest, 'response');
        assert.equal(browserResponse.statusCode, 200);
        const [chunk] = await once(browserResponse, 'data');
        assert.equal(chunk.toString(), 'x');

        const browserError = once(browserResponse, 'error');
        upstreamResponse.destroy();
        const [error] = await browserError;
        assert.instanceOf(error, Error);

        const successResponse = await fetch(`${url}/success`);
        assert.equal(successResponse.status, 200);
        assert.equal(await successResponse.text(), 'still usable');
      },
    );
  });

  it('preloads shared static dependencies without crossing lazy boundaries', async () => {
    await tmp.withDir(
      async (dir) => {
        const sourceDirectory = path.join(import.meta.dirname, 'test-fixtures/lazy-loading');
        const buildDirectory = await fs.realpath(dir.path);
        const manifest = await build(sourceDirectory, buildDirectory);

        // Three entrypoints force separate eager and base chunks, with base
        // shared transitively by eager and directly by the lazy module.
        const main = manifest['scripts/esm-bundles/main.js'];
        const other = manifest['scripts/esm-bundles/other.js'];
        const base = manifest['scripts/esm-bundles/base.js'];
        const lazy = manifest['scripts/lib/lazy.js'];
        const nested = manifest['scripts/lib/nested.js'];

        assert.lengthOf(base.preloads, 1);
        assert.lengthOf(other.preloads, 2);
        assert.includeMembers(other.preloads, base.preloads);
        assert.sameMembers(main.preloads, other.preloads);

        // The dependency shared only by lazy modules stays out of initial preloads.
        assert.lengthOf(nested.preloads, 1);
        assert.notInclude(main.preloads, nested.preloads[0]);
        assert.sameMembers(lazy.preloads, [...base.preloads, ...nested.preloads]);
      },
      { unsafeCleanup: true },
    );
  });

  it('only loads the modules an entry uses from a side-effect-free package index', async () => {
    await tmp.withDir(
      async (dir) => {
        const root = await fs.realpath(dir.path);
        const pkgDir = path.join(root, 'node_modules', 'barrel-pkg');
        await fs.outputJSON(path.join(pkgDir, 'package.json'), {
          name: 'barrel-pkg',
          type: 'module',
          main: 'index.js',
          sideEffects: false,
        });
        await fs.outputFile(
          path.join(pkgDir, 'index.js'),
          "export { small } from './small.js';\nexport { large } from './large.js';\n",
        );
        await fs.outputFile(path.join(pkgDir, 'small.js'), "export const small = () => 'small';\n");
        await fs.outputFile(path.join(pkgDir, 'large.js'), "export const large = () => 'LARGE';\n");

        const entries = path.join(root, 'assets', 'scripts', 'esm-bundles');
        await fs.outputFile(
          path.join(entries, 'a.js'),
          "import { small } from 'barrel-pkg';\nconsole.log(small());\n",
        );
        await fs.outputFile(
          path.join(entries, 'b.js'),
          "import { large } from 'barrel-pkg';\nconsole.log(large());\n",
        );

        const buildDirectory = path.join(root, 'public', 'build');
        const manifest = await build(path.join(root, 'assets'), buildDirectory);
        const { assetPath, preloads } = manifest['scripts/esm-bundles/a.js'];
        const files = await Promise.all(
          [assetPath, ...preloads].map((file) =>
            fs.readFile(path.join(buildDirectory, file), 'utf8'),
          ),
        );
        assert.notInclude(files.join('\n'), 'LARGE');
      },
      { unsafeCleanup: true },
    );
  });
});
