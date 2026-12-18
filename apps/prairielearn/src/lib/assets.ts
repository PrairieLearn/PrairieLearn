import assert from 'node:assert';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';

import express, { type ErrorRequestHandler, Router } from 'express';

import * as compiledAssets from '@prairielearn/compiled-assets';
import { HttpStatusError } from '@prairielearn/error';
import { type HtmlSafeString, html } from '@prairielearn/html';
import { run } from '@prairielearn/run';

import staticNodeModules from '../middlewares/staticNodeModules.js';
import elementFiles from '../pages/elementFiles/elementFiles.js';

import { config } from './config.js';
import { type FileTreeHash, hashFileTree } from './hash-file-tree.js';
import { APP_ROOT_PATH } from './paths.js';

let assetsPrefix: string | null = null;
let elementsHash: FileTreeHash | null = null;
let publicHash: FileTreeHash | null = null;
const cachedNodeModulesAssetHashes: Record<string, string> = {};

async function computeElementsHash() {
  elementsHash = await hashFileTree(path.join(APP_ROOT_PATH, 'elements'));
}

async function computePublicHash() {
  publicHash = await hashFileTree(path.join(APP_ROOT_PATH, 'public'));
}

/**
 * With a {@link FileTreeHash} representing the hash of a directory, returns
 * a hash of a file within that directory.
 */
function getHashForPath(hashes: FileTreeHash, assetPath: string): string {
  const components = assetPath.split('/');
  let currentHashes = hashes;
  for (const component of components) {
    const child = currentHashes.children.find((c) => c.name === component);
    if (!child) {
      // If we can't find a hash, the file probably doesn't exist. Use the highest
      // level hash we have.
      break;
    }
    currentHashes = child;
  }

  return currentHashes.hash.slice(0, 16);
}

/**
 * For an asset path to a file within a `node_modules` directory, returns the
 * name of the package that contains the file. For instance, for an asset path
 * `foo/bar.js`, returns `foo`, and for an asset path `@scope/foo/bar/baz.js`,
 * returns `@scope/foo`.
 */
function getPackageNameForAssetPath(assetPath: string): string {
  const [maybeScope, maybeModule] = assetPath.split('/');
  if (maybeScope.startsWith('@')) {
    // This is a scoped module
    return `${maybeScope}/${maybeModule}`;
  } else {
    return maybeScope;
  }
}

/**
 * Returns the version of the given package within `node_modules`.
 */
function getPackageVersion(packageName: string): string {
  const require = createRequire(import.meta.url);

  try {
    return require(`${packageName}/package.json`).version;
  } catch (e: any) {
    if (e.code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED') {
      throw e;
    }

    // If we can't directly resolve the package's `package.json` file, we'll
    // `require.resolve` the package itself, and then do a little manipulation
    // to get the `package.json` path from there.

    // Get the resolved path to the package entrypoint, which will look something
    // like `/absolute/path/to/node_modules/package-name/index.js`.
    const pkgJsonPath = run(() => {
      try {
        const pkgPath = require.resolve(packageName);

        // Strip off everything after the last `/node_modules/`, then append the
        // package name.
        const nodeModulesToken = '/node_modules/';
        const lastNodeModulesIndex = pkgPath.lastIndexOf(nodeModulesToken);
        return path.resolve(
          pkgPath.slice(0, lastNodeModulesIndex + nodeModulesToken.length),
          packageName,
          'package.json',
        );
      } catch (err: any) {
        // Some packages (namely `cropperjs`) have invalid `package.json` files
        // that refer to non-existent files. In this case, we can still try to
        // recover from things by using the path that couldn't be resolved.
        //
        // In this case, `err.path` should point to the root of the package.
        if (err.code === 'MODULE_NOT_FOUND' && err.path) {
          // Check if the path is a directory
          if (fs.lstatSync(err.path).isDirectory()) {
            return path.resolve(err.path, 'package.json');
          } else {
            return path.resolve(path.dirname(err.path), 'package.json');
          }
        }

        throw err;
      }
    });

    const pkgJson = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf-8'));
    return pkgJson.version;
  }
}

/**
 * For an asset path to a file within a `node_modules` directory, returns a
 * content hash for first-party assets, or a hash of the package version for
 * third-party assets.
 */
function getNodeModulesAssetHash(assetPath: string): string {
  const packageName = getPackageNameForAssetPath(assetPath);
  const isFirstParty = packageName.startsWith('@prairielearn/');

  if (config.devMode && isFirstParty) {
    // In dev mode, we don't want to cache the hash of our own packages, or use
    // a repeatable hash that would cause the browser to cache the asset. This
    // is because we want to be able to change them without changing the package
    // version number.
    return crypto.randomUUID();
  }

  // Reading files synchronously and computing cryptographic hashes are both
  // relatively expensive; cache hashes for the lifetime of the server process.
  const cacheKey = isFirstParty ? assetPath : packageName;
  let hash = cachedNodeModulesAssetHashes[cacheKey];
  if (!hash) {
    const hasher = crypto.createHash('sha256').update(getPackageVersion(packageName));
    // Private workspace packages can change without changing their version.
    if (isFirstParty) {
      hasher.update(fs.readFileSync(createRequire(import.meta.url).resolve(assetPath)));
    }
    hash = hasher.digest('hex').slice(0, 16);
    cachedNodeModulesAssetHashes[cacheKey] = hash;
  }
  return hash;
}

function assertAssetsPrefix(): string {
  if (!assetsPrefix) {
    throw new Error('init() must be called before accessing assets');
  }
  return assetsPrefix;
}

let initialized = false;

/**
 * Computes the hashes of directories from which we serve cacheable assets.
 * Should be run at server startup before any responses are served.
 *
 * Also initializes the assets compiler.
 */
export async function init() {
  // Specifically for tests, we avoid re-initializing things. The hashes typically
  // won't change during tests, and if they do, we won't actually care about them
  // since we won't try to load the assets from the tests.
  //
  // In production use cases, this should only be called once per process, so this
  // guard won't have any effect.
  if (initialized) return;

  await Promise.all([computeElementsHash(), computePublicHash()]);
  assetsPrefix = config.assetsPrefix;

  await compiledAssets.init({
    dev: config.compiledAssetsDevMode ?? config.devMode,
    sourceDirectory: path.resolve(APP_ROOT_PATH, 'assets'),
    buildDirectory: path.resolve(APP_ROOT_PATH, 'public/build'),
    publicPath: `${assetsPrefix}/build`,
  });

  initialized = true;
}

/**
 * Shuts down the development assets compiler if it is running.
 */
export async function close() {
  await compiledAssets.close();
}

/**
 * Applies middleware to the given Express app to serve static assets.
 */
export function applyMiddleware(app: express.Application) {
  const assetsPrefix = assertAssetsPrefix();
  const router = Router();

  // Compiled assets have a digest/hash embedded in their filenames, so they
  // don't require a separate cachebuster.
  router.use('/build', compiledAssets.handler());

  router.use(
    '/node_modules/:cachebuster',
    staticNodeModules('.', {
      // In dev mode, we assume that `node_modules` won't change while the server
      // is running, so we'll enable long-term caching.
      maxAge: '1y',
      immutable: true,
    }),
  );
  router.use(
    '/public/:cachebuster',
    express.static(path.join(APP_ROOT_PATH, 'public'), {
      // In dev mode, assets are likely to change while the server is running,
      // so we'll prevent them from being cached.
      maxAge: config.devMode ? 0 : '1y',
      immutable: !config.devMode,
    }),
  );
  router.use(
    '/elements/:cachebuster',
    elementFiles({
      publicQuestionEndpoint: false,
      coreElements: true,
    }),
  );

  // If the request reaches this point, it means that the requested asset does
  // not exist. Return a 404 error.
  router.use('/', (req, res, next) => {
    next(new HttpStatusError(404, 'Not Found'));
  });

  // Transform ENOENT errors from static file serving into 404 errors.
  router.use('/', ((err, req, res, next) => {
    if (err?.code === 'ENOENT') {
      next(new HttpStatusError(404, 'Not Found'));
      return;
    }

    next(err);
  }) satisfies ErrorRequestHandler);

  app.use(assetsPrefix, router);
}

/**
 * Returns the path that the given asset should be accessed from by clients.
 *
 * @param assetPath The path to the file inside the `/public` directory.
 */
export function assetPath(assetPath: string): string {
  const assetsPrefix = assertAssetsPrefix();
  assert(publicHash !== null);
  const hash = getHashForPath(publicHash, assetPath);
  return `${assetsPrefix}/public/${hash}/${assetPath}`;
}

/**
 * Returns the path that the given asset in node_modules should be accessed
 * from by clients.
 *
 * @param assetPath The path to the file inside the `/node_modules` directory.
 */
export function nodeModulesAssetPath(assetPath: string): string {
  const assetsPrefix = assertAssetsPrefix();
  const hash = getNodeModulesAssetHash(assetPath);
  return `${assetsPrefix}/node_modules/${hash}/${assetPath}`;
}

/** Serve the worker and support files from the same PDF.js version used by the annotator. */
export function pdfAnnotationAssets() {
  return {
    workerSrc: nodeModulesAssetPath('pdfjs-dist/build/pdf.worker.min.mjs'),
    assetsUrl: nodeModulesAssetPath('pdfjs-dist/'),
  };
}

/**
 * Returns the path a given core element asset should be loaded from.
 * Will include a hash of the `/elements` directory in the URL to allow for
 * assets to be immutably cached by clients.
 */
export function coreElementAssetPath(assetPath: string): string {
  const assetsPrefix = assertAssetsPrefix();
  assert(elementsHash !== null);
  const hash = getHashForPath(elementsHash, assetPath);
  return `${assetsPrefix}/elements/${hash}/${assetPath}`;
}

/**
 * Returns the path that client files for a given course element should
 * be loaded from. Takes into account the URL prefix and course hash to
 * allow for clients to immutably cache assets.
 */
export function courseElementAssetBasePath(courseHash: string | null, urlPrefix: string): string {
  if (!courseHash) {
    // If for some reason we don't have a course hash, fall back to the
    // non-cached path so that we don't accidentally instruct the client
    // to indefinitely cache a file without a proper cachebuster.
    return `${urlPrefix}/elements`;
  }

  return `${urlPrefix}/cacheableElements/${courseHash}`;
}

/**
 * Returns the path a given course element asset should be loaded from.
 * Takes into account the URL prefix and course hash to allow for clients to
 * immutably cache assets.
 */
export function courseElementAssetPath(
  courseHash: string | null,
  urlPrefix: string,
  assetPath: string,
): string {
  return `${courseElementAssetBasePath(courseHash, urlPrefix)}/${assetPath}`;
}

/**
 * Returns the path that client files for a given course element extension should
 * be loaded from. Takes into account the URL prefix and course hash to
 * allow for clients to immutably cache assets.
 */
export function courseElementExtensionAssetBasePath(
  courseHash: string | null,
  urlPrefix: string,
): string {
  if (!courseHash) {
    // If for some reason we don't have a course hash, fall back to the
    // non-cached path so that we don't accidentally instruct the client
    // to indefinitely cache a file without a proper cachebuster.
    return `${urlPrefix}/elementExtensions`;
  }

  return `${urlPrefix}/cacheableElementExtensions/${courseHash}`;
}

/**
 * Returns the path a given course element extension asset should be loaded from.
 * Takes into account the URL prefix and course hash to allow for clients to
 * immutably cache assets.
 */
export function courseElementExtensionAssetPath(
  courseHash: string | null,
  urlPrefix: string,
  assetPath: string,
): string {
  return `${courseElementExtensionAssetBasePath(courseHash, urlPrefix)}/${assetPath}`;
}

export function compiledScriptTag(sourceFile: string): HtmlSafeString {
  return compiledAssets.compiledScriptTag(sourceFile);
}

export function compiledStylesheetTag(sourceFile: string): HtmlSafeString {
  return compiledAssets.compiledStylesheetTag(sourceFile);
}

export function compiledStylesheetPath(sourceFile: string): string {
  return compiledAssets.compiledStylesheetPath(sourceFile);
}

export function mathjaxTags() {
  return html`
    <meta
      name="mathjax-fonts-path"
      content="${nodeModulesAssetPath('@mathjax/mathjax-newcm-font')}"
    />
    ${compiledScriptTag('mathjaxSetup.ts')}
    <script defer src="${nodeModulesAssetPath('mathjax/tex-svg.js')}"></script>
  `;
}
