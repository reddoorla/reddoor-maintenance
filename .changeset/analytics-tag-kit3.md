---
"@reddoorla/maintenance": minor
---

`analytics-tag` writes its GA4 client hook on a SvelteKit 3 site, importing `ClientInit` from `@sveltejs/kit/hooks`, instead of refusing the site. It never edits a kit 3 config: the CSP step prints the edit to make by hand (`analytics: true` in a `createKitConfig` config, otherwise the hosts), and a custom `files.routes` or `hooks.client` in a kit 3 config still refuses.
