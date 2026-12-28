---
"@reddoorla/maintenance": patch
---

The cockpit's nightly bar times a run from when it really began. A run that GitHub's fallback starts hours after the 6:07am UTC cron used to read "not recorded" while it worked; the bar now reads the run's own start, recorded by a small workflow of its own, and the cron's time stands in until that record lands.
