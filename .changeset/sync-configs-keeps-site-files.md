---
"@reddoorla/maintenance": patch
---

`sync-configs` no longer overwrites what a site added on purpose. A `playwright.config.ts` that builds on the shared config is left alone; replacing it removed the local capture server, so the smoke suite would have sent its contact form to the live ingest. The security headers are added to a site's `netlify.toml` instead of replacing the file, which set Node 24 back to 22. A site's own quotes and indentation are not drift, and no `.prettierrc.json` is written beside a site's own Prettier config.
