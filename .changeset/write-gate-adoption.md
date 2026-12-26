---
"@reddoorla/maintenance": patch
---

The nightly write gate counts a site with no `/health` endpoint yet as not applicable, so a new site no longer warns every night. A site whose `/health` once reported and now answers 404 still counts as unmeasured, under its own message. On a night that wrote nothing, failed and missing sites are named before the sites that had nothing new to write.

Three rules change when a night turns red. It is red when an audit measures nothing on a site whose stored result is 7 days old (10 for the weekly a11y sweep, so on its second miss in a row); a site with nothing stored since its launch counts from the launch. One site alone no longer reds an audit that covers three sites or fewer. Sites with nothing new to write are left out of the share of failed writes.
