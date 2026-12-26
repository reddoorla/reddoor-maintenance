# 2026-12-26: the live form-runner test file is split in five, and CI is no faster

Landed in reddoorla/reddoor-maintenance#2502. Tests only.

#2474 grew `tests/audits/form-e2e-live-runner.test.ts` to 114 cases in one file, and one run each (15.6 against 11.7 min) read as "it added about 4 minutes to CI". It is now five files under `tests/audits/form-e2e-live-runner/`, with the same 114 names, all passing. On its own the group went from 272 s to 104 s here on four cores.

**CI did not follow.** The `test:coverage` step took 687 s with the split, against 596, 639, 668, 671, 676 and 704 s on six runs before it. The belief that this file cost four minutes was run-to-run variation read as a cause. In the slow run it had finished about five minutes before the step ended.

**What does set the time.** Four workers carry about 2,280 s of tests plus 181 s of imports, so about 615 s is the floor for one runner. `tests/cockpit/snapshot-navigation.test.ts` is 513 s in one file and `tests/audits/a11y-live-spec.test.ts` 388 s. Moving the files about cannot get under the floor; a second runner, or shorter waits in those two, can.

**Tried and dropped: six workers on the four cores.** The live browser files mostly wait (39 s of CPU in 272 s), so more workers than cores looked free. One run took 620 s, inside the same spread, and two contrast cases in `a11y-live-spec.test.ts` failed: they found 16 of the 17 nodes. It was reverted. Reviving it needs that file made independent of load first.

Usage: see ledger, session_013FT5PC2o3GdUCCpYLM6agR
