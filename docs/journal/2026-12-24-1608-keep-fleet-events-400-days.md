# 2026-12-24: fleet events are kept 400 days, not 30

Landed in reddoorla/reddoor-maintenance (this PR), ahead of the R22 work-done block (#2430).

R22 counts merged updates and cleared vulnerabilities over a report's own period. Every write to `fleet_events` pruned rows older than 30 days, and 17 of the 18 sites with a next Maintenance date are Quarterly or Yearly, so the block could never have covered more than a third of its period. The finding it rests on (C01-02) read the oldest row, 11-22, as the day the table started. It was the edge of the prune: on 12-24 the oldest row is 11-24.

This goes in on its own, before the block, because each night until it lands deletes another night. 400 days is a Yearly period and a month's slack for a late cycle. The size is not a concern: 30 days hold 483 rows, so a full table is about 6,500. Every feed that reads the table already passes its own `sinceIso`.

What it cannot do is bring back what is gone from the table. Each nightly backup holds the 30 days before it, so the older rows are still in the encrypted dumps: the Actions artifacts, which expire after 30 days themselves, and the monthly Dropbox copies. Dropbox holds 10-20, 11-01 and 12-01 (listed 12-24), which together reach back to about 09-20.

**Test change.** The prune test pinned 30 days. It now keeps a row 372 days old and drops one 401 days old. The old constant turns it red.
