# @prairielearn/zod

## 3.1.3

### Patch Changes

- 03bfcda: Normalize `IdSchema` outputs by stripping leading zeros and emit JSON Schema `{ type: 'string', pattern: '^\\d+$' }` directly from `IdSchema`.

## 3.1.2

### Patch Changes

- c71261f: Upgrade all JavaScript dependencies

## 3.1.1

### Patch Changes

- 8151381: Build with the official TypeScript 7 release instead of the native preview.

## 3.1.0

### Minor Changes

- 4edf496: Add helpers for parsing and validating Express path parameters or multiple request data sources with Zod, and report unrecognized `__action` discriminators with an action-specific error

## 3.0.3

### Patch Changes

- c84e41c: Add a composable schema for parsing JSON strings.
- 53f4716: Validate that PostgreSQL IDs are positive scalar values within the `BIGINT` range, and add helpers for parsing request query parameters and bodies with consistent HTTP 400 errors.

## 3.0.2

### Patch Changes

- df28e68: Bump dependencies

## 3.0.1

### Patch Changes

- 4a0ee46: Bump dependencies

## 3.0.0

### Major Changes

- 288ff13: Upgrade to Zod 4. Zod is part of these packages' public API surface (exported schemas and schema-generic functions such as `ConfigLoader` and the `query*` helpers), so consumers must also upgrade to Zod 4. Additionally, `@prairielearn/postgres` no longer exports the `AnyRowSchema` type alias; use `z.ZodType` instead.

## 2.0.6

### Patch Changes

- 3f0b326: Upgrade all JavaScript dependencies

## 2.0.5

### Patch Changes

- 3927197: Update dependencies

## 2.0.4

### Patch Changes

- 382dbd8: Bump dependencies

## 2.0.3

### Patch Changes

- b6e03e9: Upgrade dependencies

## 2.0.2

### Patch Changes

- 3c4799a: Upgrade all JavaScript dependencies

## 2.0.1

### Patch Changes

- 8bdf6ea: Upgrade all JavaScript dependencies

## 2.0.0

### Major Changes

- 3914bb4: Upgrade to Node 24

## 1.5.1

### Patch Changes

- 0900843: Switch to the `tsgo` compiler

## 1.5.0

### Minor Changes

- 36b46ef: Add `UniqueUidsFromStringSchema` and `DatetimeLocalStringSchema`

### Patch Changes

- 70a8029: Upgrade all JavaScript dependencies

## 1.4.3

### Patch Changes

- 0425922: Upgrade all JavaScript dependencies

## 1.4.2

### Patch Changes

- c0b1c74: Enable `declarationMap`

## 1.4.1

### Patch Changes

- c72a4b8: Upgrade dependencies

## 1.4.0

### Minor Changes

- 2689a13: Introduce `ArrayFromCheckboxSchema` schema

## 1.3.6

### Patch Changes

- f571b40: Upgrade all JavaScript dependencies

## 1.3.5

### Patch Changes

- b55261c: Upgrade to TypeScript 5.9

## 1.3.4

### Patch Changes

- 23adb05: Upgrade all JavaScript dependencies

## 1.3.3

### Patch Changes

- 32e4f7b: Support passing in milliseconds into the IntervalSchema

## 1.3.2

### Patch Changes

- 678b48a: Upgrade all JavaScript dependencies

## 1.3.1

### Patch Changes

- d97b97a: Upgrade all JavaScript dependencies

## 1.3.0

### Minor Changes

- abd760d: Forbid calling `.optional()` on `BooleanFromCheckboxSchema`

## 1.2.1

### Patch Changes

- be4444e: Upgrade all JavaScript dependencies

## 1.2.0

### Minor Changes

- 8b1138e: Added schemas for parsing integers and arrays.

## 1.1.5

### Patch Changes

- cec09b5: Upgrade all JavaScript dependencies

## 1.1.4

### Patch Changes

- 82f9c2f: Upgrade all JavaScript dependencies

## 1.1.3

### Patch Changes

- 03f1008: Upgrade all JavaScript dependencies

## 1.1.2

### Patch Changes

- 984dc62: Upgrade all JavaScript dependencies

## 1.1.1

### Patch Changes

- 49bb3fa: Upgrade all JavaScript dependencies

## 1.1.0

### Minor Changes

- fd1ad7a: Add schemas for basic PostgreSQL data types
