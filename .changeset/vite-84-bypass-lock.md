---
"@reddoorla/maintenance": patch
---

The shared Playwright gate config (`configs/playwright-a11y`) passes `--bypass-lock` to its `vite dev` or `vite preview` server when the site's installed vite is 8.4 or later, so the gate's server no longer dies on vite 8.4's per-project command lock while a developer's own `pnpm dev` (or `vite preview`) is running. The preview path's `npm run build` is not flagged, so two builds of one checkout at once still collide. vite 8.3 and older never get the flag, which they reject (#2312).
