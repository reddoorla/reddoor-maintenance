# 2026-12-26: the live form-runner test file is split in five, and CI is no faster

Landed in reddoorla/reddoor-maintenance#2502. Tests only.

#2474 grew `tests/audits/form-e2e-live-runner.test.ts` to 114 cases in one file, and one run each (15.6 against 11.7 min) read as "it added about 4 minutes to CI". It is now five files under `tests/audits/form-e2e-live-runner/`, with the same 114 names, all passing. On its own the group went from 272 s to 104 s here on four cores.

**CI did not follow.** The `test:coverage` step took 687 s with the split. The 17 successful CI runs that day with #2474 had a median of 668 s (613 to 711), and the 42 without it 574 s (482 to 834). So #2474 went with about a minute and a half more, not four minutes, and the split did not win it back: in the slow run the file had finished about five minutes before the step ended. These runs are not controlled, so other merges may own part of the difference.

**A mistake on the way.** My first write-up called the whole four minutes run-to-run spread, on six baseline runs. One of the six (596 s) had started before #2474 merged. The review sorted 59 runs by the case count in their logs and found the difference.

**What does set the time.** Four workers carry about 2,280 s of tests plus 181 s of imports, so about 615 s is the floor for one runner. `tests/cockpit/snapshot-navigation.test.ts` is 513 s in one file and `tests/audits/a11y-live-spec.test.ts` 388 s. Moving the files about cannot get under the floor; a second runner, or shorter waits in those two, can.

**Tried and dropped: six workers on the four cores.** The live browser files mostly wait (39 s of CPU in 272 s), so more workers than cores looked free. One run took 620 s, faster than most but within the range above, and two contrast cases in `a11y-live-spec.test.ts` failed: they found 16 of the 17 nodes. It was reverted. Reviving it needs that file made independent of load first.

Usage: see ledger, session_013FT5PC2o3GdUCCpYLM6agR
