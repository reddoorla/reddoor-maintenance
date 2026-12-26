---
"@reddoorla/maintenance": patch
---

A failed Prismic master download now prints `FAILED download` with the cause, for a rejected fetch, a timeout and a stream that breaks midway. It printed only `fetch failed` or the timeout message before. The URL in those messages is shown without its query, so a token in it stays out, and an error with an empty message names its code.
