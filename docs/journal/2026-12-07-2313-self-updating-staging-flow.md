## 2026-12-07 — `launch`'s bootstrap no longer strips the staging-flow Renovate preset (P1-30)

**Why.** At 3:03pm PT, `launch mantis-landscaping`, run from a cloud session on the operator's "run those steps", stopped at the branch-protection read: HTTP 403, the Claude GitHub App, the same wall as Roalson on 10-28. Before it stopped, its `self-updating` bootstrap opened reddoorla/mantis-landscaping#102. That PR rewrote `renovate.json` to the template and dropped `github>reddoorla/.github:renovate-staging-flow`. Merged, it would have sent Mantis's Renovate PRs to `main` and bypassed `staging`. #102 was closed unmerged. The operator chose to fix the template before running `launch` from his laptop (workspace `decisions/2026-12-07-2307-p1-30-mantis-launch-from-laptop.md`).

**Cause.** `renovate.json` was byte-matched in both `self-updating` and `sync-configs`, against one fixed `extends` list. Nothing under `src/recipes` knew the staging flow existed, so every staging-flow site read as drifted. Any staging-flow site launched since that flow began would have been offered the same PR.

**Fix.** `renovateConfigCompliant` (`src/recipes/sync-configs/renovate-config.ts`) accepts the template, or the template plus `renovate-staging-flow` in either order, and nothing else. Another preset, an extra key, a duplicate, a missing org preset or bad JSON is still drift. Both recipes skip a compliant file, the way they already skip a compliant `renovate.yml`.

**Proven.** There are 3 new tests: unit cases, a `self-updating` noop with no PR, and a `sync-configs` noop. The affected suites pass 62 of 62. Three mutations each turned a test red: unwiring `self-updating` (1 red), unwiring `sync-configs` (1 red), and switching off the staging-flow branch (3 red).
