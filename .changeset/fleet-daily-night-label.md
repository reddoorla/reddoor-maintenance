---
"@reddoorla/maintenance": patch
---

The nightly `fleet_daily` writer labels a night by the conductor's 06:07Z clock, so a fallback that starts late in the day no longer replaces the row of the next night. An `--only` run merges only into its own night, and a step the guard skipped gets its result filled in on the next night. A re-run still running at its wait's end replaces the newest night's older result, and the next night fills it in. A conductor log with no summary is classified by its plan line.
