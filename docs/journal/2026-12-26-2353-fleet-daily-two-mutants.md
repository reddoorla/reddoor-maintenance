# Two nightly-record mutants that stopped being caught

Landed as tests only. Since reddoorla/reddoor-maintenance#2501, `1-rerun-second-row` and
`8-skip-overwrites` in `tests/fleet-daily/write.mutations.json` survived. Neither is a defect in the
writer: #2501 moved the code out from under the fixtures.

- **`1-rerun-second-row`.** The night key was "Pacific date less 6 hours" and is now the last 06:07Z
  clock. The test's re-run starts at 15:00Z, which was another night under the old key and is the same
  night under the new one, so keying on the attempt's start gave the same answer. The new test re-runs
  after the next clock, before that night's row exists.
- **`8-skip-overwrites`.** With a row in place, a skip run that got past the skip rule now goes to the
  merge path, which lands no step and writes nothing. So the old test passes with the rule removed.
  The rule still does the work when the night has no row, which is the usual order: the fallback
  finishes in seconds while the clock's conductor is still running. Without the rule it would write a
  row with every step "skipped". The new test covers that.

The six entries whose `find` no longer matches were already re-aimed on `claude/ic4-cockpit-pages`
(#2215), so they are not touched here.

Usage: see ledger, session_013FT5PF8j485oSxhbZXYsyR
