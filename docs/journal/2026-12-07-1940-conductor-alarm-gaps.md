# 2026-12-07 — The nightly conductor reports a night no pass ran, and the clock loses its grace

Landed in reddoorla/reddoor-maintenance#2340, closing reddoorla/reddoor-maintenance#2326 and reddoorla/reddoor-maintenance#2327 (both filed from review round 3 of reddoorla/reddoor-maintenance#2324). Worker card "conductor alarm gaps", started by the 12-07 PM cockpit.

**Why.** The `17 2 * * *` fallback cron is GitHub's to start, and it starts anywhere from under an hour to over 22 hours late. So the cron meant for night D can start after night D+1's clock has already run. Judged against D+1, it found D+1's pass and went green, and night D's dead clock was never reported (#2326). Separately, the 30-minute grace for the clock had lost its purpose. Since #2324, `clockRanSince` runs after the 80 to 100 minute pass, so it already sees a clock run created a few minutes late. All the grace still did was keep a fallback starting within 30 minutes of 06:07Z green after a dead clock (#2327).

**What changed.** Every `schedule` fallback now also checks the night before its own. If that night had no clock run and the conductor dispatched none of its eight nightlies in it, no fallback reported it, so this one fails with `clock-missed`, naming the night and the eight nightlies. It names them and does not re-run them: by then the next night's pass has already run them. The grace is gone. A check that fails is retried once, 30 s later, and then reported as `clock-check-failed`, which still fails the run but does not claim the clock missed.

**Belief corrected on contact.** The issue and the brief suggested judging a fallback by its scheduled time (the 02:17Z cron minute, which belongs to the previous night). The run history says that would make things worse. GitHub started 17 of the 20 fallback runs since 11-17 between 09:48Z and 12:31Z, after that day's 06:07Z. Judged by its cron, that usual run belongs to the previous night. A dead clock would then surface about 28 hours late instead of about 4, and that night's nightlies would run a day late. Start-time judging happened to suit the common case, so it stays, and the look-back covers the rare case. The history also showed that #2324's replay test had mislabelled the 12-03 00:31Z run as "night of 12-02". It was the 12-02 cron, 22 h 14 min late, so it was for night 12-01. 12-03's own cron either came 24 h 56 min late (12-04 03:13Z) or never came.

**Measured.**

- The two named inputs are red on `origin/main` and green here: #2326 went from `skipped=8`, no alarm, code 0 to `clock-missed` for night D, code 1; #2327 went from `clockMissed false, code 0` to `true, 1`.
- 12 mutations each turn a test red, from 1 to 7 tests each; the table is in the PR body.
- 10 new tests.
- Seven existing fixtures, then two more in round 1, gained the night-before clock run (the real one where they replay 11-30 to 12-02); no assertion of theirs changed.
- The pinned test "the clock gets 30 minutes: 06:36Z is still its window" changed on the operator's answer (workspace `decisions/2026-12-07-1910-conductor-pinned-clock-grace-test.md`, option 1).

**Defects found in review.** Round 1 (3 Opus lenses) was dirty with two majors:

- A single API error on the new look-back turned a healthy night red and told the tracker the clock missed. Fixed by the retry and `clock-check-failed`.
- The test file's fake GitHub listed runs created after its own "now", so no test proved the clock check runs after the pass. Checking the clock before the pass turned no test red. The fake now lists a run only once it exists, and that mutation turns two tests red.

Round 2 was minors only:

- Folded in: the check-failed wording, the pause before the retry, a stale comment, one more fixture.
- Filed: reddoorla/reddoor-maintenance#2347 (a missed night reported twice), reddoorla/reddoor-maintenance#2348 (a partial-pass dead night, pre-existing), reddoorla/reddoor-maintenance#2349 (any conductor run counts as the clock, pre-existing), reddoorla/reddoor-maintenance#2352 (a failed look-back is never retried the next day).

**Honest accounting.** My mutation runner had no `finally`. When it hit a pattern that round 2 had reworded, it crashed and left the M6 mutation in the script. A second crashed run then left M4 on top of it. I found both by re-reading the script's diff before committing, not from a test. The runner now restores the file in a `finally`, and the committed script was compared byte for byte against a clean copy after the final run.

Usage: $10.11, 3285/144597 tokens, 17740322/694313 cache, rate limit allowed (cumulative for the session, read before landing; the review agents are not included).
