# 2026-12-26: the nightly bar times a late run from its real start (#2087)

The overview's nightly bar assumed the run starts at 06:07Z, when the Netlify clock fires. On a night the clock misses, GitHub's fallback starts it hours later. The bar's five-hour window could close before that run finished, or before it began, so it read "not recorded" while the run was working.

The fallback's cron says 02:17Z, and I first took that for its start. It is not: 58 of the last 60 fallbacks began between 07:54Z and 21:43Z, because GitHub delays scheduled runs. The one recent real miss, on 12-16, began at 13:29Z, 7h22m after the clock.

The first design had the conductor write its own start to Turso. The header of `fleet-daily.yml` stopped that: the conductor holds no Turso secrets, on purpose. So a separate workflow, `fleet-nightly-start.yml`, fires when a conductor run starts. It cannot delay or fail a nightly.

What needs care:

- **About half the conductor's runs do nothing.** The fallback runs every day and skips in about 12 seconds when the clock already ran. Recording every start would have moved the bar daily, so the start is recorded only once the first nightly, the backup, was dispatched since the run began.
- **The scheduled time stands in, as before, whenever no start is recorded:** a fallback that finds the backup already done and runs only the rest, a backup that could not be dispatched, or a GitHub read or database write that keeps failing. None of these files an issue, because the only cost is the old reading.
- **A run's own start time includes its wait in the queue.** One run says 06:58:42Z and its job began at 07:11:39Z. So the job's start is what gets recorded.
- **An `--only` run of the backup records a start too.** It matters only on a night with no row, because a recorded row wins.
- **The window stops at the next scheduled start.** A run that begins after 01:07Z would cross 06:07Z, when the bar moves to the next night.

A page already open and reading "not recorded" when a late run begins does not re-read until the next 06:07Z. A reload shows it. That is left as it is.

Not proven here: the workflow has not run on Actions, because `workflow_run` fires only from the default branch. The first real run is the night after it lands. A `NIGHTLY_START` line in its log says what it decided.
