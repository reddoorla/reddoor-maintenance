# 2026-12-26: a waiting draft follows its report day into another month

Landed in the PR that closes #2221, #2224, #2226, #2228, #2229 and #2230, all follow-ups to #2157.

**The two choices were the operator's (2026-12-26).** #2221: treat a move into another month like one within it, unless the site already has a report for that month. #2224: take the approval back once per move; if he approves again, it stands, and the report sends on its old date with the preview he saw.

**What "moved" means across months.** A due date also changes month when a report is sent mid-cycle, or when a Testing report pushes Maintenance a cycle on. Those are not edits to this draft's date, and carrying a ready draft a quarter ahead would be wrong. So a draft changes month only when the report day plus the frequency alone gives the new date.

**One month at most.** Built first with no limit, and two reviewers found what that did. A frequency changed from Monthly to Yearly carried a ready draft a year out, where an approval would have sent today's numbers next year. A Testing draft moved a quarter out stayed in the queue, and the nightly drafts no Maintenance report beside a pending Testing one, so the client would have had none until then. The issue's own examples are a few days over a month's end. A draft now moves to the month before or after, and anything further is left as it was, with a line saying so. That limit was the worker's pick.

**A belief corrected on contact.** The issue reads as if any report-day edit moves a cycle. It does not: `nextDueDate` counts from the last send, and uses the report day only on a site that has never sent (or withdrawn) a report of that type. On every other site an edited report day changes nothing. That is how the cycle has always worked, and it is not changed here.

**An earlier month used to draft a second report.** The pile-up guard looked only for pending drafts of an earlier month. It now stops for a pending draft of any other month.

**One night behind (#2226).** The next-due dates were written before the moves, so Maintenance followed a moved Testing report a night late. Testing now moves first, Maintenance is planned from where it landed, and the dates are written last. The cost: a run killed while drafting writes no next-due dates, and the workflow already fails a run with no `NEXT_DUE_WRITE` line.

**The mark moved out of the store.** The store used to check the take-back mark and rewrite it in the same write, so a render that failed left the digest saying the earlier move had finished. The mark is now rewritten before the render, and the store only checks it. If the operator approves after a failed second move, that approval stands too. In one narrow case he was never told: he approves during that second render, before any digest named the move.
