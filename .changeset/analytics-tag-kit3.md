---
"@reddoorla/maintenance": minor
---

`analytics-tag` writes its GA4 client hook on a SvelteKit 3 site, importing `ClientInit` from `@sveltejs/kit/hooks`, instead of refusing the site. It never edits a kit 3 config: the CSP step prints the hosts to add by hand and names `sveltekit.config.js`, and a custom `kit.files.routes` or `hooks.client` in a kit 3 config still refuses.
