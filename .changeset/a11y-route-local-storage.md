---
"@reddoorla/maintenance": minor
---

A `reddoor.a11yRoutes` entry can now be `{ "path": "/", "localStorage": { "intro-seen": "1" } }`: the a11y audit stores the values before the page loads and takes them out again before the next route, so a page behind a first-visit intro is scanned too. A maintenance report reads a ready deploy in any letter case.
