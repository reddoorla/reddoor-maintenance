# 2026-12-24: a Maintenance report lists the work done in its period

Built in reddoorla/reddoor-maintenance (this PR), R22 of the 2026-12-22 wide review (#2430). Held for the operator's read of the wording.

A client's report said the site was healthy and never said what we did. It now carries a block between the checks and the Lighthouse scores: "THIS QUARTER", the dates counted, then one row for each kind of work that happened. With nothing to list, there is no block.

**The source is `fleet_events`, and only three of its event types.** `pr_automerged` counts rounds of software updates, `vuln_cleared` sums the vulnerabilities it cleared, and `cert_renewed` says the certificate was renewed. Each is written by the job that did or saw the thing. Deploys are left out: most are rebuilds from a content publish, which is the client's work, not ours.

**Beliefs corrected on contact.**

- The feed looked like a full history. It was pruned nightly to 30 days, so on 12-24 its oldest event was 2026-11-24T07:40Z. #2431 raised the retention to 400 days first, on its own, because each night deleted another day.
- A site with a staging branch records each update twice, once per branch. Vineyard showed 9 merges since 11-24, of which 5 were the staging twin of a live one. Only merges to the live branch count.

**The first quarter is partial, and says so.** The block's dates start at the oldest recorded event, not at the period's first day, so January's reports read "from 11.24.2026" rather than claim a count for weeks nobody recorded.

**Counted once, at the draft, and stored.** `reports.work_done` holds the counts, so a re-render or a retry shows the same numbers. It is not the `commentary` column: a note there keeps the approval click (R19), and this block must not. A failed count leaves the block out and never stops a draft.

**Measured** read-only on 12-24: every site with a next Maintenance date would have at least one row. Vineyard's reads "4 rounds of software updates" and "3 security issues found and fixed".

**A row that wrapped.** "4 rounds of software updates installed" ran to two lines at 390 px and sat on the rule under it. "installed" went.

**Mutations,** each against `tests/reports/work-done.test.ts`, the file restored after:

| Mutant                                   | Result |
| ---------------------------------------- | ------ |
| the heading renders with nothing to list | red    |
| work from before the period is listed    | red    |
| work from after the period is listed     | red    |
| another site's work is listed            | red    |
| staging twins are counted                | red    |

The last mutation run hit a time limit and left its mutant in the source; a grep of the restored lines before the commit is what caught it.
