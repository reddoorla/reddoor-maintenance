---
"@reddoorla/maintenance": minor
---

`measure()` in `@reddoorla/maintenance/smoke` now reports text cut at the left edge as well as the right, text in closed shadow roots (in Chromium), text a clip margin lets paint past its box, and cut text in an inert box that sits inside the screen, such as a page behind a consent dialog. An inert marquee or carousel track wider than the screen still passes. It no longer reports text the visitor can scroll to inside a scroll box, such as a wide table, but it does when that box is the page's own full-screen scroller. Text above the top of the page, such as a hidden skip link, is not reported. Closed shadow roots are read through a short Chromium debugging session; if that fails, the page is measured without them. It is also faster on pages with many `clip-path: inset()` boxes.
