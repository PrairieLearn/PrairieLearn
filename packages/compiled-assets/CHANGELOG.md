# @prairielearn/compiled-assets

## 4.2.0

### Minor Changes

- fa2ce5c: Support SVG files referenced from stylesheets

### Patch Changes

- c6e35fa: Handle upstream connection resets in the development asset proxy without crashing PrairieLearn.

## 4.1.18

### Patch Changes

- f0d7f2a: Bundle `.ttf` font files referenced from stylesheets, as is already done for `.woff` and `.woff2`.

## 4.1.17

### Patch Changes

- eeca6f4: Preserve lazy import boundaries in production module preloads while preloading transitive static dependencies.

  Serve dynamically imported ESM chunks through the development asset proxy.

## 4.1.16

### Patch Changes

- c71261f: Upgrade all JavaScript dependencies

## 4.1.15

### Patch Changes

- f61dbe4: Wait for both development asset compiler contexts to finish disposing before `close()` resolves.

## 4.1.14

### Patch Changes

- 8151381: Build with the official TypeScript 7 release instead of the native preview.

## 4.1.13

### Patch Changes

- 73ca8ef: Bump express dependency

## 4.1.12

### Patch Changes

- 439df7c: Use second argument of Array.from

## 4.1.11

### Patch Changes

- 5fcb568: Migrate esbuild target to es2022

## 4.1.10

### Patch Changes

- df28e68: Bump dependencies

## 4.1.9

### Patch Changes

- 4a0ee46: Bump dependencies

## 4.1.8

### Patch Changes

- 4ad46ed: Remove dev dependency on node-fetch

## 4.1.7

### Patch Changes

- e253b31: Migrate package builds and executable links to pnpm.

## 4.1.6

### Patch Changes

- 3f0b326: Upgrade all JavaScript dependencies

## 4.1.5

### Patch Changes

- 3927197: Update dependencies

## 4.1.4

### Patch Changes

- 54a4c6d: Use OS-assigned ports for esbuild development asset servers.
- 382dbd8: Bump dependencies

## 4.1.3

### Patch Changes

- d482019: Mark `fs/promises` and `module` as external in browser bundles to work around issues with `web-tree-sitter`.
- e80a5a5: List direct dependencies explicitly
- b6e03e9: Upgrade dependencies
- Updated dependencies [b6e03e9]
  - @prairielearn/html@5.0.3

## 4.1.2

### Patch Changes

- 144cd19: Upgrade all JavaScript dependencies

## 4.1.1

### Patch Changes

- 3c4799a: Upgrade all JavaScript dependencies
- 373afc1: Pin Express 4-era dependencies to current major versions
- Updated dependencies [3c4799a]
  - @prairielearn/html@5.0.2

## 4.1.0

### Minor Changes

- a6b3d9d: Emit `sizes.json` with per-entry-point bundle sizes during build

## 4.0.1

### Patch Changes

- 8bdf6ea: Upgrade all JavaScript dependencies
- Updated dependencies [8bdf6ea]
  - @prairielearn/html@5.0.1

## 4.0.0

### Major Changes

- 3914bb4: Upgrade to Node 24

### Patch Changes

- Updated dependencies [3914bb4]
  - @prairielearn/html@5.0.0

## 3.3.3

### Patch Changes

- 0900843: Switch to the `tsgo` compiler
- Updated dependencies [0900843]
  - @prairielearn/html@4.0.24

## 3.3.2

### Patch Changes

- efe7435: Add Total size columns to build stats that sum entry point sizes with their code-split chunks

## 3.3.1

### Patch Changes

- 926403c: Upgrade `globby` to latest version
- 70a8029: Upgrade all JavaScript dependencies
- Updated dependencies [70a8029]
  - @prairielearn/html@4.0.23

## 3.3.0

### Minor Changes

- d087e37: Immediately 404 if a built asset isn't found

## 3.2.9

### Patch Changes

- 0425922: Upgrade all JavaScript dependencies
- Updated dependencies [0425922]
  - @prairielearn/html@4.0.22

## 3.2.8

### Patch Changes

- c0b1c74: Enable `declarationMap`
- Updated dependencies [c0b1c74]
  - @prairielearn/html@4.0.21

## 3.2.7

### Patch Changes

- c72a4b8: Upgrade dependencies
- Updated dependencies [c72a4b8]
  - @prairielearn/html@4.0.20

## 3.2.6

### Patch Changes

- f571b40: Upgrade all JavaScript dependencies
- Updated dependencies [f571b40]
  - @prairielearn/html@4.0.19

## 3.2.5

### Patch Changes

- ca3712e: Upgrade all JavaScript dependencies

## 3.2.4

### Patch Changes

- b55261c: Upgrade to TypeScript 5.9
- Updated dependencies [b55261c]
  - @prairielearn/html@4.0.18

## 3.2.3

### Patch Changes

- 0edbdcb: Upgrade more JavaScript dependencies
- 23adb05: Upgrade all JavaScript dependencies
- Updated dependencies [23adb05]
  - @prairielearn/html@4.0.17

## 3.2.2

### Patch Changes

- 325af47: Fix paths for preloads

## 3.2.1

### Patch Changes

- 678b48a: Upgrade all JavaScript dependencies
- Updated dependencies [678b48a]
  - @prairielearn/html@4.0.16

## 3.2.0

### Minor Changes

- 6e2ba4f: Define `process.env.NODE_ENV` when bundling JavaScript

## 3.1.0

### Minor Changes

- 791b1c7: Support preloading assets, and assets processed with ESM + code splitting

## 3.0.18

### Patch Changes

- d97b97a: Upgrade all JavaScript dependencies

## 3.0.17

### Patch Changes

- be4444e: Upgrade all JavaScript dependencies
- Updated dependencies [be4444e]
  - @prairielearn/html@4.0.15

## 3.0.16

### Patch Changes

- deb4635: Drop `express` dependency

## 3.0.15

### Patch Changes

- cec09b5: Upgrade all JavaScript dependencies
- Updated dependencies [cec09b5]
  - @prairielearn/html@4.0.14

## 3.0.14

### Patch Changes

- 82f9c2f: Upgrade all JavaScript dependencies
- Updated dependencies [82f9c2f]
  - @prairielearn/html@4.0.13

## 3.0.13

### Patch Changes

- 03f1008: Upgrade all JavaScript dependencies
- Updated dependencies [03f1008]
  - @prairielearn/html@4.0.12

## 3.0.12

### Patch Changes

- 984dc62: Upgrade all JavaScript dependencies
- Updated dependencies [984dc62]
  - @prairielearn/html@4.0.11

## 3.0.11

### Patch Changes

- 49bb3fa: Upgrade all JavaScript dependencies
- Updated dependencies [49bb3fa]
  - @prairielearn/html@4.0.10

## 3.0.10

### Patch Changes

- 0921653: Upgrade to latest version of esbuild

## 3.0.9

### Patch Changes

- 4a8b376: Upgrade all JavaScript dependencies
- Updated dependencies [4a8b376]
  - @prairielearn/html@4.0.9

## 3.0.8

### Patch Changes

- 9d7d790: Upgrade all JavaScript dependencies
- Updated dependencies [9d7d790]
  - @prairielearn/html@4.0.8

## 3.0.7

### Patch Changes

- 315d931: Upgrade all JavaScript dependencies
- Updated dependencies [315d931]
  - @prairielearn/html@4.0.7

## 3.0.6

### Patch Changes

- 4b79275: Upgrade all JavaScript dependencies
- Updated dependencies [4b79275]
  - @prairielearn/html@4.0.6

## 3.0.5

### Patch Changes

- 852c2e2: Upgrade all JavaScript dependencies
- Updated dependencies [852c2e2]
  - @prairielearn/html@4.0.5

## 3.0.4

### Patch Changes

- a8438ff: Upgrade all JavaScript dependencies
- Updated dependencies [a8438ff]
  - @prairielearn/html@4.0.4

## 3.0.3

### Patch Changes

- 24a93b8: Upgrade all JavaScript dependencies
- Updated dependencies [24a93b8]
  - @prairielearn/html@4.0.3

## 3.0.2

### Patch Changes

- 0f7c90f: Upgrade all JavaScript dependencies
- Updated dependencies [0f7c90f]
  - @prairielearn/html@4.0.2

## 3.0.1

### Patch Changes

- 901fce8: Upgrade all JavaScript dependencies
- Updated dependencies [901fce8]
  - @prairielearn/html@4.0.1

## 3.0.0

### Major Changes

- 4f30b7e: Publish as native ESM

### Patch Changes

- Updated dependencies [4f30b7e]
  - @prairielearn/html@4.0.0

## 2.0.17

### Patch Changes

- c7e6553: Upgrade all JavaScript dependencies
- Updated dependencies [c7e6553]
  - @prairielearn/html@3.1.7

## 2.0.16

### Patch Changes

- 207602a: Upgrade all JavaScript dependencies
- Updated dependencies [207602a]
  - @prairielearn/html@3.1.6

## 2.0.15

### Patch Changes

- 3395c25: Upgrade all JavaScript dependencies
- Updated dependencies [3395c25]
  - @prairielearn/html@3.1.5

## 2.0.14

### Patch Changes

- dce0fa3: Upgrade all JavaScript dependencies
- Updated dependencies [dce0fa3]
  - @prairielearn/html@3.1.4

## 2.0.13

### Patch Changes

- abfd5cc: Upgrade all JavaScript dependencies
- Updated dependencies [abfd5cc]
  - @prairielearn/html@3.1.3

## 2.0.12

### Patch Changes

- 2da23ab: Upgrade all JavaScript dependencies
- Updated dependencies [2da23ab]
  - @prairielearn/html@3.1.2

## 2.0.11

### Patch Changes

- 1523b97b0: Upgrade all dependencies
- Updated dependencies [1523b97b0]
  - @prairielearn/html@3.1.1

## 2.0.10

### Patch Changes

- Updated dependencies [3cd0f83fa]
  - @prairielearn/html@3.1.0

## 2.0.9

### Patch Changes

- 8dd894623: Upgrade all dependencies
- Updated dependencies [8dd894623]
  - @prairielearn/html@3.0.9

## 2.0.8

### Patch Changes

- bd0053577: Upgrade all dependencies
- Updated dependencies [bd0053577]
  - @prairielearn/html@3.0.8

## 2.0.7

### Patch Changes

- f03853d90: Upgrade all dependencies
- Updated dependencies [f03853d90]
  - @prairielearn/html@3.0.7

## 2.0.6

### Patch Changes

- 6cad75197: Upgrade all dependencies
- Updated dependencies [6cad75197]
  - @prairielearn/html@3.0.6

## 2.0.5

### Patch Changes

- 10cc07dcc: Upgrade all dependencies
- Updated dependencies [10cc07dcc]
  - @prairielearn/html@3.0.5

## 2.0.4

### Patch Changes

- 098f581da: Upgrade all dependencies
- Updated dependencies [098f581da]
  - @prairielearn/html@3.0.4

## 2.0.3

### Patch Changes

- 2b003b4d9: Upgrade all dependencies
- Updated dependencies [2b003b4d9]
  - @prairielearn/html@3.0.3

## 2.0.2

### Patch Changes

- Updated dependencies [2c5504f1f]
  - @prairielearn/html@3.0.2

## 2.0.1

### Patch Changes

- 8fd47d928: Upgrade all dependencies
- Updated dependencies [8fd47d928]
  - @prairielearn/html@3.0.1

## 2.0.0

### Major Changes

- f71a12d41: Add support for stylesheets; use esbuild asset server in dev mode

## 1.0.2

### Patch Changes

- Updated dependencies [638d27585]
  - @prairielearn/html@3.0.0

## 1.0.1

### Patch Changes

- 2b18ac41b: Upgrade all dependencies
