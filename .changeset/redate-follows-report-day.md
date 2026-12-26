---
"@reddoorla/maintenance": minor
---

A waiting report draft now follows an edited report day into another month: the same draft takes the new date and month, its preview is redone and its approval comes back. If the site already has a report for that month, the draft stays and the nightly says so. The approval is taken back once per move, so approving again stands. A run that crosses midnight no longer moves a report on its own send day, and "waiting N days" counts from the take-back.
