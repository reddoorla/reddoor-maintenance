# 2026-12-26: the nightly conductor judges a night by its nightlies, not by a clock run

Branch `claude/ic-conductor`. Addresses #2347, #2348, #2349 and #2352, and item 1 of #2328 (the test that pins the 06:07:00.000Z bound).

The look-back added in #2340 asked one question of a finished night: did a conductor run exist in it? A run that existed was taken as the clock, whatever it dispatched. That is wrong in both directions. A clock run whose eight dispatches all failed cleared its night (#2349a), and a person's `only=` run cleared it too (#2349b). A night that got five of its eight nightlies, because a fallback straddled 06:07Z, passed both checks (#2348). A second fallback in the same night repeated the report the first had already filed (#2347). And a night whose look-back check failed twice was never looked at again, because the next fallback only looked one night back (#2352).

Now each night is judged by its eight nightlies: any that the conductor did not dispatch on main in that night is a gap, and the line names them. The clock run only changes the wording. Each fallback prints one `NIGHTLY_CONDUCTOR night-check night=<iso> result=<clean|missed|unknown>` line per night it judged, and the next fallback reads those lines from the logs of the conductor's earlier schedule runs in the last three nights. A night settled `clean` or `missed` is not judged again; one settled `unknown` is, and a missing clock run there is a miss even when its nightlies ran. A log that cannot be read settles nothing, and the run says so. Two or three nights back, a night with no line is judged only when no readable fallback ran in the 24 h after it, so old logs from before these lines raise no report. The own-night check now runs whenever the fallback dispatched anything, not only when it dispatched all eight, so a part-run night is reported (#2348).

The schedule listing and log reads add API calls: one listing of the conductor's schedule runs, two calls per earlier fallback in the window, then eight listings for the night before. Nights two and three back are read only in the cases above.

**Test changes.** Each is a fixture that pinned the old "a clock run clears the night" rule, so the previous nights now carry their passes. Listed by test:

- The 12-01, 12-02 and 11-30 fixtures (the "replaying 12-01 to 12-03" block) gained the passes of the nights before, because the clock run alone no longer clears a night. Two assertions changed from `lines.at(-1)` to `toContain`, since the look-back now prints a line after the summary. The 12-01 test's `lines[0]` is now the new `NIGHTLY_CONDUCTOR_PLAN total=8` line, so its skip line is `lines[1]`.
- The "a late run that re-dispatches only what the clock's pass failed to start" test gained the 10-09 clock run, which it always had in reality: the fallback dispatched only smoke because the clock's pass ran.
- The "a clock run in the night before, or one of its nightlies the conductor ran, clears it" test was rewritten, as #2349 asks: a clock run alone, and one nightly alone, no longer clear a night.
- The look-back check-failure tests use the nightly listing where the night's nightlies are judged, since a healthy night now reads its clock run only when it has to.

**Mutations** (each applied to `scripts/nightly-conductor.mjs`, the test file run, source restored byte-identical):

- `<` to `<=` in `clockRanSince`: red (the 06:07:00.000Z case, #2328).
- Unrun `> 0` back to all eight: red.
- Look-back settled filter dropped: red (#2347).
- Unknown treated as settled: red (#2352).
- Unreadable log counted as read: red.
- `dispatched > 0` back to all planned: red (#2348).
- `LOOK_BACK_NIGHTS` 3 to 1: red.

The workflow's issue-body sentence for `clock-missed` said the clock did not fire, which is no longer always true, so it now names both cases. The first-deployment case is a fallback whose log has only the old-format miss line, which the new code does not read as a settled night.

**Review round 1 (the coordinator's findings, one further commit).**

- A run's own id is excluded by comparing the ids as strings. `GITHUB_RUN_ID` is a string and the listed id a number, so the run used to read its own unfinished log and say so on every schedule run.
- A fallback's log covers the window it looked back over only when it reached its last line, `NIGHTLY_CONDUCTOR checks-done`, or when it is from before the plan line (it has the summary and no plan line). A log cut earlier still settles the nights its night-check lines name, but it does not count as having looked at the nights beyond them. A cut-off fallback therefore no longer hides a dead night from the next fallback, which reports it once.
- The unreadable-log line is one line, its error cut to 200 characters, so the multi-line XML body of a 404 is readable.
- A comment above `NIGHTLIES` says what adding a nightly does to the night before it.
- New tests cover the mutations the review found surviving, each shown red: unknown with no clock run, own-night missed and unknown lines, the own-night settled guard, log order, the look-back length, both bounds of the 24 h window, the `conductedIn` bound, the job name, and the self-run id.
- Re-running the reviewer's healthy simulation over the fixed script gives 4213 scheduled runs, 0 false alarms, and 0 self-reads (it had reported a self-read on every run before this fix). The reviewer's case scripts behave as intended. Two cases repeat a report on a manual re-run of the same fallback, because the re-run replaces that run's own log and a new attempt cannot see the old one; a rerun of a fallback can repeat a miss it already printed.

**Review round 2 (clean).** The checks-done line is printed only by a schedule run, last, after every check; a dispatch run never prints it. A failed listing or log read is not retried, so a night can go unjudged after three API failures, and the first run then stays red; this is left as the spec has it. The replay's 12-16 run dispatched eight nightlies; an earlier note said seven, which came from the replay script's own start time and not from the run.

Usage: see ledger, session_013FT5PBnhxfAawUbij3fMTC
