---
'@prairielearn/named-locks': patch
---

Call `onNotAcquired` when waiting for a lock times out, instead of throwing the database error.
