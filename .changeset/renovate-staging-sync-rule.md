---
"@reddoorla/maintenance": patch
---

`sync-configs` and `self-updating` accept a site's `renovate.json` that carries the staging sync job's one `packageRules` entry. Before, they read it as drift and replaced the file with the template, which dropped that rule and the site's `renovate-staging-flow` preset.
