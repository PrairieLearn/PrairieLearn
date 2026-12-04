# @prairielearn/prairiemq

## 1.0.1

### Patch Changes

- 0d2370b: Accept Redis version strings without a patch component in INFO output, treating `7.2` as `7.2.0`.

## 1.0.0

### Major Changes

- 0ba2e68: Introduce PrairieMQ as a shared Redis-backed queue library with fair group scheduling, retries, delayed and recurring jobs, and worker recovery.
