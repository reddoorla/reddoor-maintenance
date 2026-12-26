# 2026-12-26 — fleet_daily writer: the accepted minors (#1769, #2100, #2325, #2328)

Landed on branch `claude/ic-fleet-daily` as eight commits, not yet a PR.

The night a row belongs to was `Pacific date less 6 h`, which changes its label at 14:00Z while the conductor's night starts at 06:07Z. A fallback that started between 14:00Z and 06:07Z took the label of the next night and replaced that night's row, so the missed night's results disappeared (#2325). The label is now the Pacific date of the conductor's night start, and a test holds it equal to `nightStart` over a year.

An `--only` run used to merge into the newest full run within 24 hours. It now merges into the night its own clock names, or writes nothing. The 24-hour window could reach across a night boundary (#1769 item 2).

A step the guard skipped kept no conclusion, because only `running` steps were filled the next night. Skipped steps are filled now and keep their outcome (#1769 item 1).

A squash counted as a merge when its subject ended `(#N)`, whoever committed it, and the listing was bounded by `until`. A squash now counts only when GitHub's web-flow committed it, and the walk starts at main's head (#1769 items 4 and 7).

A conductor that died before its summary wrote no row. The writer now reads the plan line (`NIGHTLY_CONDUCTOR_PLAN total=<n>`) that the other PR adds to the conductor. Until that PR lands, nothing prints the line, so the old refusal still applies (#1769 item 3).

The workflow's concurrency group takes `queue: max`, so a third queued run no longer cancels a pending one (#1769 item 6).

The script's exit moved into `exitWhenSettled` and is tested with child processes. Mutant: a 0 ms fallback goes red on the held-interval case. The 200 KB case stayed green on Linux, where the pipe is synchronous, so that case does not pin the fallback (#2100).

Test changes: the test named "an --only run with no night in the 24 hours before it writes nothing" is renamed; the first-parent count test gained `committer`/`committedAt` and an `until`, with its expected values unchanged; the fixture lines said "within 12 h" and now say the conductor's wording (#2328). Eight mutants are in `tests/fleet-daily/write.mutations.json` (5 to 11), all red on their commit.
