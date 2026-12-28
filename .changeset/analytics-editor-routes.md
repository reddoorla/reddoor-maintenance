---
"@reddoorla/maintenance": patch
---

The GA4 tag stays off on the Prismic `/preview` and `/slice-simulator` routes, even on the production host. `initAnalytics` returns a new `"editor-route"` outcome for them; `/previews` and similar paths still load.
