---
"@reddoorla/maintenance": patch
---

The nightly write gate counts a site with no `/health` endpoint yet as not applicable, so a new site no longer warns every night. A site whose `/health` once reported and now answers 404 still counts as unmeasured, under its own message. On a night that wrote nothing, failed and missing sites are named or counted before the sites that had nothing new to write.
