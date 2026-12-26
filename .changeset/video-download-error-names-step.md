---
"@reddoorla/maintenance": patch
---

A failed Prismic master download now prints `FAILED download` with the cause, for a rejected fetch, a timeout and a stream that breaks midway. It printed only `fetch failed` or the timeout message before.
