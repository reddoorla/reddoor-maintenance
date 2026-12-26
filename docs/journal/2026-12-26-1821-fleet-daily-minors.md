# 2026-12-26 — fleet_daily writer: the accepted minors (#1769, #2100, #2325, #2328)

Landed on branch `claude/ic-fleet-daily` as commits, not yet a PR. With this change #1769 closes: every item in it is either fixed here or named below as not done.

The night a row belongs to was `Pacific date less 6 h`, which changes its label at 14:00Z while the conductor's night starts at 06:07Z. A fallback that started between 14:00Z and 06:07Z took the label of the next night and replaced that night's row, so the missed night's results disappeared (#2325). The label is now the Pacific date of the conductor's night start, and a test holds it equal to `nightStart` over a year.

An `--only` run used to merge into the newest full run within 24 hours. It now merges into the night its own clock names, or writes nothing. The 24-hour window could reach across a night boundary (#1769 item 2).

A step the guard skipped kept no conclusion, because only `running` steps were filled the next night. Skipped steps are filled now and keep their outcome (#1769 item 1).

A squash counted as a merge when its subject ended `(#N)`, whoever committed it, and the listing was bounded by `until`. A squash now counts only when GitHub's web-flow committed it, and the walk starts at main's head. A `Merge pull request #N` commit needs web-flow too: a merge a person made is not a landed PR (#1769 items 4 and 7).

A conductor that died before its summary wrote no row. The writer now reads the plan line (`NIGHTLY_CONDUCTOR_PLAN total=<n>`) that the other PR adds to the conductor. Until that PR lands, nothing prints the line, so the old refusal still applies (#1769 item 3).

The workflow's concurrency group takes `queue: max`, so a third queued run no longer cancels a pending one (#1769 item 6).

A failed or cancelled fleet-daily run filed nothing, so a night with no row was invisible. The run now opens one deduped issue, "Nightly fleet-daily row failing", the way the other nightlies do, and closes it on a green main run that wrote its row. The writer's step output `wrote=yes|no` gates the close, so a green guard run that wrote nothing on purpose does not close it. The one permission added is `issues: write`. The open step carries `JOB_STATUS` as the sibling steps do, because the tests pin it on every run-failure step; that is an env var, not a secret (#1769 item 5).

The script's exit moved into `exitWhenSettled` and is tested with child processes. A 0 ms fallback goes red on the held-interval case. The pipe is not synchronous: when the reader of a 1 MB stderr write is two seconds late, a 0 ms fallback delivers 255,808 of 1,000,005 bytes and the 10 s fallback delivers all of it. The two seconds start at the child's first byte, not at spawn. With the delay starting at the first byte, the 200 KB payload still let the 0 ms control deliver every byte on 4 of 11 runs, so the payload is 1 MB; 8 runs of the file were green after that, including 2 with two CPU loops and 1 with six. The test pins both, and the script's call site at 10 s (#2100).

A run's `created_at` stays the night's clock. A run created seconds before 06:07Z but conducted after it is labelled the night before, as the clock would label it.

Review round 1 (the one major and its followups): a run cut before its summary, with a plan line and nothing else, replaced the night's row with nulls. Now it merges into a night that has a row, and a step a cut run only started never overwrites a finished one. A merge that lands no step writes nothing and reports `wrote=no`, so a green run that changed nothing cannot close a failure issue. The row output lives in `appendRowOutput`, which `main` calls. A cut log's skipped count is one helper, `skippedCount`.

Review round 2, finding 1 (a regression of round 1): the refusal that keeps a finished step from a cut run also refused every `running` step, so an `--only` re-run that outlived its wait (its summary says `wait_exceeded=1`) left the night's older result standing, and the next night had nothing to fill. A run that printed its summary now replaces a completed step with its `running` one, and the next night fills the conclusion. The refusal stays for a run cut before its summary. Tests: the slow re-run end to end through `writeFleetDaily`, with both states asserted, and a cut `--only` log that leaves a completed step alone.

Review round 3 found two effects of that change, both as `main` behaves today. Only the newest earlier row is ever filled, so a `running` step written to an older night (a re-read of the same log, or "Re-run all jobs") stayed `running` for good: an older night now takes no `running` step at all (round 4 found that the first fix guarded only completed steps). And a slow re-run nulled the coverage columns its step stamps, because the merge kept the coverage block whole and not each column; it now keeps per column.

The row-failure issue's steps also require `github.event.workflow_run.head_branch == 'main'`, and the body says "this fleet-daily run failed and wrote no row". A conductor run from a branch no longer reaches the open step. The evaluator in the tracking-issue test now reads that context.

Mutants: seven in `tests/fleet-daily/write.mutations.json` (ids 5 to 11), five more there (12 to 17), two for round 2 (44, 45: the re-run refused again, and a cut log let through), and three for rounds 3 and 4 (46 to 48). Three in `tests/scripts/cli-lib.mutations.json` (the helper's and the call site's 0 ms fallback, and the late-reader case's 0 ms fallback, id 20). Six in `tests/build/fleet-daily-issue.mutations.json` (the head guard on each step, the close gate, the open `failure()`-only, `issues: write`, the Backlog line), and one for the header. All red on their commit.

Test changes: the 200 KB late-reader pair is now a 1 MB pair (`FAILS_AFTER_1MB`), and the two-second delay starts at the first byte; the test named "an --only run with no night in the 24 hours before it writes nothing" is renamed; the first-parent count test gained `committer`/`committedAt` and an `until` argument, and its second case now expects 1, because a merge commit a person made no longer counts (the expectation changed from 2); the fixture lines said "within 12 h" and now say the conductor's wording; the two cut-run tests with plan-only logs expect `none`, not `merged`, because a merge that lands no step is none; the pinned open and close lists grow to 23 each, the open-step count 22 to 23, and the query call sites 44 to 46; the generic green-close test skips the output-gated close, which has its own tests.

Not done: the skipped count is no longer decisive for a cut log with a row, because such a run always merges; its mutant is pinned by the helper's own test instead.
