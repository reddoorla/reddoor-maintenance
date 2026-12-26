# 2026-12-26 — An unreadable run time no longer takes the overview down

Lands in the PR for reddoorla/reddoor-maintenance#2089, the first of the issue cleanup's `maint-cockpit-overview` package.

`pacificStamp` throws on a string that is not a time, and two callers checked only that the string was there: the run start behind "Last finished", and the check time of a failed deploy. Either one stored badly made `/` a 502. Both now go through `isTime`, and fall back to words the page already had: the night's name, and "date not recorded".

**Why the guard is at the callers and not inside `pacificStamp`.** A formatter that returned words on a bad time would put them mid-sentence ("in the run that started date not recorded"). Each caller already had a sentence for a missing time.

**The deploy case was not in the issue.** Its fixture threw the same `RangeError` through the same page load, so it is fixed here. Every other caller on the overview filters its stamps by `Date.parse` first.

Usage: see ledger, session_013FT5PEzf8QL2KV4NBWmiDb
