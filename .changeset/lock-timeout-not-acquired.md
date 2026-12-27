---
'@prairielearn/named-locks': patch
---

Limit the wait for a row lock across queued callers and call `onNotAcquired` when that wait times out.
