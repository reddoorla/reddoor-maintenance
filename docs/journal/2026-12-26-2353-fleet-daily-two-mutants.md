# Two nightly-record mutants that stopped being caught, and one real gap beside them

Since reddoorla/reddoor-maintenance#2501, `1-rerun-second-row` and `8-skip-overwrites` in
`tests/fleet-daily/write.mutations.json` survived. The guards they break still work: #2501 moved the
code out from under the fixtures. The review of the new tests found a case beside them that was wrong.

- **`1-rerun-second-row`.** The night key was "Pacific date less 6 hours" and is now the last 06:07Z
  clock. The test's re-run starts at 15:00Z, which was another night under the old key and is the same
  night under the new one, so keying on the attempt's start gave the same answer. The new test re-runs
  after the next clock, on a night whose own clock was missed.
- **`8-skip-overwrites`.** With a row in place, a skip run that got past the skip rule now goes to the
  merge path, which lands no step and writes nothing, so the old test passed with the rule removed.
  The rule still does the work when the night has no row. The new test covers that.
- **The gap: a skip run cut before its summary.** #2501 classifies such a run by its plan line, so with
  no row for the night it was written as a full night with its steps "skipped". It now counts as a skip
  run. Narrow: it needs the clock's row write to have failed and the fallback to be cut off within its
  few seconds.
- **A belief corrected.** The first version of this entry said the fallback usually finishes while the
  clock's run is still working. It cannot: `fleet-nightly.yml` queues the two in one concurrency group,
  and on 12-26 the clock's run ended at 07:50Z and the fallback was created at 08:40Z.

The six entries whose `find` no longer matches were already re-aimed on `claude/ic4-cockpit-pages`
(#2215), so they are not touched here.

Usage: see ledger, session_013FT5PF8j485oSxhbZXYsyR
