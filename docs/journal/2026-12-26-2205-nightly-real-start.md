# 2026-12-26: the nightly bar times a late run from its real start (#2087)

The overview's nightly bar assumed the run starts at 06:07Z, when the Netlify clock fires. On a night the clock misses, GitHub's fallback starts it at 02:17Z, about 20 hours later. The bar's five-hour window had closed by then, so it read "not recorded" for the whole of a run that was working.

The first design had the conductor write its own start to Turso. The header of `fleet-daily.yml` stopped that: the conductor holds no Turso secrets, on purpose. So a separate workflow, `fleet-nightly-start.yml`, fires when a conductor run starts. It cannot delay or fail a nightly.

What needs care:

- **Most conductor runs do nothing.** The fallback runs every day and skips in about 12 seconds when the clock already ran. Recording every start would have moved the bar daily, so the start is recorded only once the first nightly, the backup, was dispatched since the run began.
- **Two cases fall back to the scheduled time, as before:** a fallback that finds the backup already done and runs only the rest, and a write that fails. Neither files an issue, because the only cost is the old reading.
- **An `--only` run of the backup records a start too.** It matters only on a night with no row, because a recorded row wins.
- **The window stops at the next scheduled start.** A run from 02:17Z has five hours, which crosses 06:07Z, when the bar moves to the next night.

Not proven here: the workflow has not run on Actions, because `workflow_run` fires only from the default branch. The first real run is the night after it lands. A `NIGHTLY_START` line in its log says what it decided.
