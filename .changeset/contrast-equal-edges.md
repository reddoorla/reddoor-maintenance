---
"@reddoorla/maintenance": patch
---

The accessibility audit's check for text the same colour as its background is more exact. It now reports invisible text that a parent box clips, and invisible text scrolled out of its own scrolling box; both used to pass. Text that a popup covers, or a slider carries away, while the check runs is named and not failed. An element the pixel check could not run on is counted apart, with the reason, instead of being called invisible.
