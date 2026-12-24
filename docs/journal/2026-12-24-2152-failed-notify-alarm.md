# 2026-12-24: a lead nobody was emailed about raises an alarm

Landed in reddoorla/reddoor-maintenance (this PR), part 1 of the workspace brief `briefs/2026-12-24-cockpit-followups/lead-alarms.md`. Part 2, the reschedule route, is reddoorla/reddoor-website#508.

On 2026-11-10 two people wrote in through reddoorla.com, the notification send failed for both, and both were stored with `notify_status = 'failed'`. Nothing read that value. The bounce alarm counts `bounced` only, so the two leads sat there, status `new`, for 44 days, until the Reddoor-wide review found them.

**Why it rides the bounce count instead of getting its own.** `NotifyBounceCounts` already reaches the nightly digest, the cockpit, the site page and the morning report. One optional `failed` number on it reaches all four with no migration and no new wiring. It gets its own item (`notify-failed:<site>`) and its own words, because the fix differs: a bounce means a bad address, a failed send means a lead to read now.

**One is enough, and age does not clear it.** The bounce alarm needs three, or one permanent, inside 14 days. A failed send gets neither allowance. A 14-day window would have dropped the two 11-10 rows a month ago, and they are the case this exists for. The only thing that clears it is the existing acknowledge button on the submission. Marking the row read does not, because opening a lead is not the same as someone having answered it. Spam never counts.

**Measured on the live store, with a client that refuses anything but SELECT.** Those two rows are the only `failed` ones in the fleet. The new code turns them into one item for reddoorla.com, metric 2, level broken. Nothing was written, so they alarm on the first digest after this deploys.

**Mutations: 12, all red**, listed in the PR.

**Two existing assertions changed.** They pinned that a `failed` row shows no chip and offers no acknowledge. That was the defect. The other statuses in both loops are untouched.

**Found and left alone.** Every row is stored as `skipped` first, and the notify step overwrites that with `sent` or `failed`. For a non-spam lead, a lasting `skipped` therefore means the step never recorded an outcome: it was cut off, or the stamp itself failed. One live row reads that way, `skipped` and still `new`, from 2026-11-15 at 9:16pm PT. Whether its email went out is not known from the row. This alarm does not count it. The `/how` page still says "repeated bounces raise an alarm for us", which is true and now incomplete.

Usage: see ledger, session_013FT5PFASzLWbUZvrQNjpcn
