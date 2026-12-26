# 2026-12-26 — fleet_daily writer: the accepted minors (#1769, #2100, #2325, #2328)

Landed on branch `claude/ic-fleet-daily` as eleven commits, not yet a PR. With this change #1769 closes: every item in it is either fixed here or named below as not done.

The night a row belongs to was `Pacific date less 6 h`, which changes its label at 14:00Z while the conductor's night starts at 06:07Z. A fallback that started between 14:00Z and 06:07Z took the label of the next night and replaced that night's row, so the missed night's results disappeared (#2325). The label is now the Pacific date of the conductor's night start, and a test holds it equal to `nightStart` over a year.

An `--only` run used to merge into the newest full run within 24 hours. It now merges into the night its own clock names, or writes nothing. The 24-hour window could reach across a night boundary (#1769 item 2).

A step the guard skipped kept no conclusion, because only `running` steps were filled the next night. Skipped steps are filled now and keep their outcome (#1769 item 1).

A squash counted as a merge when its subject ended `(#N)`, whoever committed it, and the listing was bounded by `until`. A squash now counts only when GitHub's web-flow committed it, and the walk starts at main's head (#1769 items 4 and 7).

A conductor that died before its summary wrote no row. The writer now reads the plan line (`NIGHTLY_CONDUCTOR_PLAN total=<n>`) that the other PR adds to the conductor. Until that PR lands, nothing prints the line, so the old refusal still applies (#1769 item 3).

The workflow's concurrency group takes `queue: max`, so a third queued run no longer cancels a pending one (#1769 item 6).

A failed or cancelled fleet-daily run filed nothing, so a night with no row was invisible. The run now opens one deduped issue, "Nightly fleet-daily row failing", the way the other nightlies do, and closes it on a green main run that wrote its row. The writer's step output `wrote=yes|no` gates the close, so a green guard run that wrote nothing on purpose does not close it. The one permission added is `issues: write`. The open step carries `JOB_STATUS` as the sibling steps do, because the tests pin it on every run-failure step; that is an env var, not a secret (#1769 item 5).

The script's exit moved into `exitWhenSettled` and is tested with child processes. Mutant: a 0 ms fallback goes red on the held-interval case. The 200 KB case stayed green on Linux, where the pipe is synchronous, so that case does not pin the fallback (#2100).

Test changes: the test named "an --only run with no night in the 24 hours before it writes nothing" is renamed; the first-parent count test gained `committer`/`committedAt` and an `until`, with its expected values unchanged; the fixture lines said "within 12 h" and now say the conductor's wording (#2328). Mutants: seven in `tests/fleet-daily/write.mutations.json` (ids 5 to 11), all red on their commit. The 0 ms fallback mutant was run by hand: red on the held-interval case. The row-failure step's four mutants were run by hand: the close back to plain `success()`, `issues: write` removed, the Backlog line removed, and the open limited to `failure()`, each red.

Not done: a conductor run whose head is not main still reaches the writer's failure step with the `github.ref` guard true, since workflow_run runs on the default branch. The writer returns nothing for such a run, so only a crash on one would file. The guard on `head_branch` would need the evaluator to model that context, which was left alone.

The merge-count's `Merge pull request #N` rule keeps its subject-only condition, as the brief said. Only the squash rule now requires web-flow.
