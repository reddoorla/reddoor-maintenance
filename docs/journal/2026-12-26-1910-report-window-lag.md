# 2026-12-26: reports stop a day earlier, and a timed-out read stops at all (#1724, #2097, #1727)

GA can take 24 to 48 hours to finish a day. In winter the nightly drafts around 11:40pm Pacific, so
"yesterday" is about a day old; after 2027-03-14 the same job runs at about 12:40am and yesterday is
40 minutes old. Both report windows now end the day before yesterday all year (the operator,
2026-12-26). A report drafted on Jan 10 counts to Jan 8.

The lead count used the same function as the dashboard's lead panel. The report's leads move with its
analytics, so both cover the same days; the panel keeps ending yesterday, on `dashboardWindows`.

Two reviewers caught a third user: the "Since" links on `/submissions` called the report's function
directly and moved a day off the panel. The test that pins them never ran, because its file name
matched no vitest project. It is renamed `period-href.ssr.test.ts`.

**#2097.** The traffic block gave a site 30 seconds, then freed its slot while the abandoned read went
on to the next account. The timeout now fires a signal that both reads check before each account,
and the search read before each property. A request already sent is not cut off: it keeps its own
30-second limit, so a slot can still be shared for that long.

**#1727.** The property's timezone is read by `fetchPropertyTimeZone` in `ga/admin.ts`, on the
caller's client, so an attempt still signs in once.
