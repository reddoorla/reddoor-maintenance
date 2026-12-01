---
"@reddoorla/maintenance": patch
---

The a11y and lighthouse audits, and the config the smoke-suite recipe writes, pass `--bypass-lock` to the site's `vite dev` and `vite preview` when the site's vite is 8.4 or later, so a local all-audits run, or one beside a developer's `pnpm dev`, no longer loses its servers to vite 8.4's per-project command lock (#2312). `npm run build` is still not flagged, so two builds of one checkout at once still collide, and sites that already carry the recipe's config keep their unflagged copy until it is updated.
