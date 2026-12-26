---
"@reddoorla/maintenance": minor
---

On a site that has not yet sent a report of that type, a waiting draft now follows an edited report day into the month before or after: the same draft takes the new date and month, its preview is redone and its approval is taken back. If the site already has a report for that month, or the new date is further off, the draft stays and the nightly says so. The approval is taken back once per move, so approving again stands. A run that crosses midnight no longer moves a report on its own send day, and "waiting N days" counts from the take-back.
