---
"@reddoorla/maintenance": patch
---

The shared Playwright gate config (`configs/playwright-a11y`) passes `--bypass-lock` to its `vite dev` or `vite preview` server when the site's installed vite is 8.4 or later, so the gate no longer dies on vite 8.4's per-project command lock while a developer's own `pnpm dev` is running. vite 8.3 and older never get the flag, which they reject (#2312).
