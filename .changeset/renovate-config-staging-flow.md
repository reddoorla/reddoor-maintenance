---
"@reddoorla/maintenance": patch
---

`self-updating` (run by `launch`) and `sync-configs` no longer rewrite a staging-flow site's `renovate.json`

Both recipes byte-matched `renovate.json` against a template that extends `github>reddoorla/.github:renovate-config` alone. So every staging-flow site, whose file also extends `renovate-staging-flow`, read as drifted. `launch mantis-landscaping` opened reddoorla/mantis-landscaping#102 (2026-12-07), which dropped the staging-flow preset; merged, it would have pointed Renovate's PRs at `main` instead of `staging`.

`renovate.json` is now compliance-checked, like `renovate.yml`. It is left alone when it extends the org preset alone, or the org preset plus `renovate-staging-flow`, with `$schema` and no other key. Anything else is still drift and gets the template.
