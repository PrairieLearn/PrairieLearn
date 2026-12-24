---
'@prairielearn/named-locks': patch
---

When waiting for a lock times out, call `onNotAcquired` instead of throwing the database error, and never wait longer than `timeout`.
