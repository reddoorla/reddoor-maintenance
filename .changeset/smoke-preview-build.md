---
"@reddoorla/maintenance": patch
---

The smoke audit no longer builds a `gateServer: "preview"` site twice: when the suite's own server makes the build, the audit leaves it to that. The `smoke-suite` recipe's Playwright config finds the site's vite from its own folder, so it passes `--bypass-lock` whatever directory Playwright was started in, and a site that is not `"type": "module"` gets a CommonJS version.
