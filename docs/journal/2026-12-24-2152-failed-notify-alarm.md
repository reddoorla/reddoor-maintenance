# 2026-12-24: a lead nobody was emailed about raises an alarm

Landed in reddoorla/reddoor-maintenance (this PR), part 1 of the workspace brief `briefs/2026-12-24-cockpit-followups/lead-alarms.md`. Part 2, the reschedule route, is reddoorla/reddoor-website#508.

On 2026-11-10 two people wrote in through reddoorla.com, the notification send failed for both, and both were stored with `notify_status = 'failed'`. Nothing read that value. The bounce alarm counts `bounced` only, so the two leads sat there, status `new`, for 44 days, until the Reddoor-wide review found them.

**Why it rides the bounce count instead of getting its own.** `NotifyBounceCounts` already reaches the nightly digest, the cockpit, the site page and the morning report. One optional `failed` field on it (how many, and when the newest came in) reaches all four with no migration and no new wiring. It gets its own item (`notify-failed:<site>:<newest lead's time>`) and its own words, because the fix differs: a bounce means a bad address, a failed send means a lead to read now.

**One is enough, and age does not clear it.** The bounce alarm needs two inside 14 days. A failed send gets neither allowance. A 14-day window would have dropped the two 11-10 rows a month ago, and they are the case this exists for. The existing acknowledge button on the submission clears it, and so does marking the lead as spam. Marking the row read does not, because opening a lead is not the same as someone having answered it.

**Measured on the live store, with a client that refuses anything but SELECT.** Those two rows are the only `failed` ones in the fleet. The new code turns them into one item for reddoorla.com, metric 2, level broken. Nothing was written, so they alarm on the first digest after this deploys.

**What the review caught.** Three reviewers, two majors, both reproduced and both from the missing age limit or the threshold of one.

- The alarm said to acknowledge the lead on the site page, but that page lists the newest 25 (the reads behind it stop at 200). A lead behind 25 newer ones raised an alarm nobody could clear from there. Every unacknowledged failed lead is now on the page, however old.
- On the count alone, acknowledging one lead and having another fail before the next digest left the same key and the same number, so the digest saw nothing new and was not sent. The newest failed lead's time is now part of the key. The cost: acknowledging the newest while an older one is still open makes the older one read as new once, and a new failure restarts the item's "first flagged" date even while an older lead is still open.

**Left as it is.** After an acknowledge, the site page clears at once and the overview clears at the next nightly digest, because it reads the nightly roll-up. Bounces have always worked that way.

**Two existing assertions changed.** They pinned that a `failed` row shows no chip and offers no acknowledge. That was the defect. The other statuses in both loops are untouched. The parity test's generated rows can now be acknowledged whatever their status. Before that, a browser copy that counted acknowledged failures passed it.

**Found and left alone.** A non-spam row left `skipped` had no recipient to notify, or its notify step never recorded an outcome; the row does not say which. One live row reads that way and is still `new`, from 2026-11-15 at 9:16pm PT. This alarm does not count it. The `/how` page still says "repeated bounces raise an alarm for us", which is true and now incomplete.

Usage: see ledger, session_013FT5PFASzLWbUZvrQNjpcn
