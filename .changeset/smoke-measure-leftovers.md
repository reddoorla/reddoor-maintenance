---
"@reddoorla/maintenance": minor
---

`measure()` in `@reddoorla/maintenance/smoke` now reports text cut at the left edge as well as the right, text in closed shadow roots (in Chromium), text a clip margin lets paint past its box, and cut text in an inert box that sits inside the screen, such as a page behind a consent dialog. It no longer reports text the visitor can scroll to inside a scroll box, such as a wide table. It is also faster on pages with many `clip-path: inset()` boxes.
