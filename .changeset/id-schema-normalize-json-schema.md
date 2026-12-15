---
'@prairielearn/zod': patch
---

Normalize `IdSchema` outputs by stripping leading zeros and emit JSON Schema `{ type: 'string', pattern: '^\\d+$' }` directly from `IdSchema`.
