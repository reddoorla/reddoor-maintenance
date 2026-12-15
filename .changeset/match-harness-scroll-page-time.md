---
"@reddoorla/maintenance": minor
---

The matching harness can load a timer-driven reference before it is compared. `matching/harness.json` takes an optional `scrollPageTime` (ms of page time per scroll step) and `scrollSteps` (80 by default). `gate.sh` passes them to page-diff as `--scroll-page-time` / `--scroll-steps` (claude-skills#30, `c3a80da` or later) and prints page-diff's header line for each page. It refuses to start when the installed page-diff does not take the flag, and stops on a bad value in `harness.json`.

What counts changes too:

- `uncountable()` refuses a run taken at another scroll page time or step count, and any run carrying a `--pin-state` (a diagnostic, like a mask).
- `strikes.mjs` now asks `uncountable()` which runs are comparable, so its stall history and `next.mjs`'s score agree.

`match-harness --scroll-page-time <ms>` writes the key into a new `harness.json`; use 250 for a Blux reference, which loads photos and reveals from timers. A site's existing `harness.json` is never rewritten. A site that sets neither key runs page-diff as before.

The three scripts are regenerated from reddoorla/the-tower-burbank#20, and their v0.124.0 bodies upgrade in place.
