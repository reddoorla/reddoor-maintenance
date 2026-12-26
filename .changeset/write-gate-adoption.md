---
"@reddoorla/maintenance": patch
---

The nightly write gate counts a site with no `/health` endpoint yet as not applicable, so a new site no longer warns every night. A site whose `/health` once reported and now answers 404 still counts as unmeasured, under its own message. On a night that wrote nothing, a failed write is named before the sites that had nothing new to write.
