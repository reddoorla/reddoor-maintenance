---
"@reddoorla/maintenance": minor
---

Audits and browser checks no longer send hits to a site's GA4. Every browser this package opens answers requests to Google's analytics hosts itself, and Lighthouse blocks the same list. A site's own specs under the shared Playwright config, and its Lighthouse config, get this with the site's next bump.
