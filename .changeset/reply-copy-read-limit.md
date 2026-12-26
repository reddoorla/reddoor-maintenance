---
"@reddoorla/maintenance": minor
---

`resolveReplyCopy` (`/forms/prismic`) gives each Prismic read 2 seconds, then goes on without it, so a Prismic that hangs can no longer lose a visitor's message: it is sent with the default wording. Each read also gets `{ fetchOptions: { signal } }` as its last argument. A site's reader should pass it on to its Prismic client, so the hung request is ended. Until it does, the message is still sent, but later page loads and confirmation wording in the same function wait on that request, and a rate-limited read keeps retrying after the limit.
