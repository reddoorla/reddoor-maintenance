---
"@reddoorla/maintenance": patch
---

The analytics audit and `analytics-tag` no longer read a comment that names `initAnalytics(` as a call, so a JSDoc line in a site's privacy code no longer refuses the install. A real call still counts, and a mention after code on the same line still fails closed.
