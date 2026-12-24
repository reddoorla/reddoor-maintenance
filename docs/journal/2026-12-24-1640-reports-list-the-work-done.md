# 2026-12-24: a Maintenance report lists the work done in its period

Built in reddoorla/reddoor-maintenance (this PR), R22 of the 2026-12-22 wide review (#2430). The operator read the wording on 12-24 and answered "Ship as written".

A client's report said the site was healthy and never said what we did. It now carries a block between the checks and the Lighthouse scores: "WORK DONE", the dates counted, then one row for each kind of work that happened. With nothing to list, there is no block.

**The source is `fleet_events`, and only two of its event types.** `pr_automerged` is a merged Renovate update; the ones Renovate titled `[security]` are counted apart. `cert_renewed` says the certificate was renewed. Deploys are left out: most are rebuilds from a content publish, which is the client's work, not ours.

**Beliefs corrected on contact.**

- The feed looked like a full history. It was pruned nightly to 30 days, so on 12-24 its oldest event was 2026-11-24T07:40Z. #2431 raised the retention to 400 days first, on its own, because each night deleted another day.
- A site with a staging branch records each update twice, once per branch. Vineyard showed 9 merges since 11-24, of which 5 were on staging. Those are not counted. Lock-file maintenance goes to staging alone there, so its count is low, never high. A repo whose only update branch is staging carries no suffix; that is reddoor-website, our own site.

- "3 security issues found and fixed" was the row the review killed. `vuln_cleared` fires whenever the open-alert count reaches zero: a dismissed alert records it, and so does one failed read of the alerts, so 3 issues with a flap between them read as 6. Counts that fall over two nights (5, 2, 0) read as 2. A client would have been told something nobody could show. Merged security updates are a smaller number and a provable one.
- "THIS QUARTER" could contradict its own dates: a first report covers 30 days, and a report whose neighbour was covered by a Testing one spans two cycles. The heading is now "WORK DONE", with the dates under it.

**The window is the report's period, one day back.** A draft is made partway through its last day, and the next period starts the day after, so a merge that evening was in neither report. Both ends move back a day, so consecutive reports neither skip a day nor count one twice. Two rare gaps remain, both undercounts: a draft superseded by a Testing one and never sent keeps its days, and a merge first recorded after the draft is dated before the next period.

**The first quarter is partial, and says so.** The block's dates start at the oldest recorded event, not at the period's first day, so January's reports read "from 11.24.2026" rather than claim a count for weeks nobody recorded.

**Counted once, at the draft, and stored.** `reports.work_done` holds the counts, so a re-render or a retry shows the same numbers. It is not the `commentary` column: a note there keeps the approval click (R19), and this block must not. A failed count leaves the block out and never stops a draft.

**Measured** read-only on 12-24: every site with a next Maintenance date would have at least one row. Vineyard's reads "3 rounds of software updates" and "1 security update".

**A row that wrapped.** "4 rounds of software updates installed" ran to two lines at 390 px and sat on the rule under it. "installed" went.

**Mutations,** each against `tests/reports/work-done.test.ts`, the file restored after:

| Mutant                                   | Result |
| ---------------------------------------- | ------ |
| the heading renders with nothing to list | red    |
| work from before the period is listed    | red    |
| work from after the period is listed     | red    |
| another site's work is listed            | red    |
| staging merges are counted               | red    |
| a cleared alert counts as work           | red    |
| the sent email leaves the block out      | red    |
| the draft day's own work is counted      | red    |

An earlier mutation run hit a time limit and left its mutant in the source; a grep of the restored lines before the commit is what caught it. A second slip cost more: a trimmed vitest config left out `vitest.no-credentials-setup.ts`, and digest tests run with it (from the R19 checkout, 16:44Z) wrote over two bookkeeping rows in the live `digest_state` table. No report, site or lead row changed and nothing was sent; the nightly digest rewrites both. A config made to skip the slow global setup must keep the setup file.
