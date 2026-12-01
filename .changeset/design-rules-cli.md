---
"@reddoorla/maintenance": minor
---

New `reddoor-maint design-rules [url|path…] [--base <url>] [--rule R2] [--json]` command: the encoded design-review rules R2 (reduced motion) and R9 (heading levels), until now runnable only as this repo's `scripts/design-rules.mts`, now run from the package, so a site's CI can check its own built preview. A path is resolved under `--base` (keeping its own path), which also adds the routes listed in the site's `package.json#reddoor.a11yRoutes`. Exit 1 on a fail, 2 when nothing failed but something was unmeasured (a page not answering 2xx, the browser not launching, no page to check), 0 when every check passed, 64 on a usage error. It needs Playwright's Chromium installed in the site, as the a11y audit does.
