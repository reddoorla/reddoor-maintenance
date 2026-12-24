# 2026-12-24: a clean Maintenance report sends on its due date with no click

Landed in reddoorla/reddoor-maintenance (this PR), R19 of the operator's 2026-12-23 answers (#2429).

A Maintenance report with no blockers now sends on its due date without the approval click. The click stays for the four cases he named: a report with a note, an override, a site's first report, and a hidden analytics block. The decision lives in `src/reports/unattended.ts` and runs inside `report --send-ready`, just before the send reads its queue. It writes the ordinary approval, named "unattended: clean on its due date", so every gate the send already has still applies and there is no second send path.

**Why at the send, not at the draft.** A draft can be a week old by its due date and nothing refreshes it in between. The run re-ticks the evidence and scores and re-renders the body first, then judges the refreshed row, so a check that failed since the draft keeps the click. It does not re-measure analytics: the send step holds no Google credentials.

**What else keeps the click.** Four more cases are not "a clean report on a running schedule": a type other than Maintenance, a row with no due date, a site that is not maintained or whose frequency is None, and a report whose approval he took back himself. Review added two: a due date the cycle has since moved past, and a report over 7 days late. A take-back by the nightly, for a moved due date, does not hold it. A subject override counts as an override. The approval is one conditioned write, so a note, a withdraw or a moved date that lands while the run works wins.

**Measured** against the live store on 12-24, read-only, with each site's last analytics figures and today's health. Of the 18 sites with a next Maintenance date, 3 would send on their own today (ERP Industrials, CalTex, MSOT). Five are held only by today's open vulnerabilities (Vineyard, Espada, Revogen, Beachfront Dentistry, Reddoor) and would go once those clear. Five are first reports (both Williamsons, Roalson Interests, Mantis Landscaping, Julia Johnson). Five have a hidden analytics block (Sonder, LA Homelessness Initiative, Data Dynamiq, 1836dig, 29 Navy).

**What he sees.** The morning digest and the site page say "no click needed: sends on its own <day>" on such a draft. Adding a note keeps it waiting, and withdrawing skips the cycle. The overview's "approved by one of us first" count leaves these out, since nobody did.

**What the first review round caught** (three lenses, five major findings, all fixed here):

- August's "test send via Claude" rows counted as a site's earlier report, so a real first report could have gone out unread. They are excluded, by the same test the overview used.
- A changed frequency, or a late Testing report that covers the cycle, moved the due date but not the draft's own. The run now asks the schedule again.
- An approval the run gave and then failed to send stayed approved, so a note added afterwards did nothing. Each run now takes back its own unsent approvals and decides again, and the send's claim refuses one that has gained a note. A claimed row is never taken back, since its email may have gone out.
- A digest that had said "no click needed" stayed quiet when that stopped being true. It now mails again.
- `docs/runbooks/continuity.md` told a stand-in that nothing client-facing goes out without a human. It now says which reports do, and that a note holds one.

**What the second round caught.** One major: a report held only by a blocker was promised "then it sends on its own", and if the blocker cleared after the 7-day cut-off, the digest never said the promise had lapsed. The ask now names the last day it can send, and the digest mails when that passes. One site's unreadable maintenance day would also have stopped every unattended send and the digest; it now holds only its own report.

**What a clean text merge hid.** R18 (reddoorla/reddoor-maintenance#2453) made Google Indexed block a Maintenance send while this PR waited on CI. The two merged without a conflict, and nine tests here then went red: a "clean" draft with no Google answer now waits, which is the rule R18 wants. The fixtures gained the pass. The send step cannot ask Google itself, so a draft whose Google answer is a fail or unknown waits until someone presses "refresh preview".

**Assertions changed.** Two in `cockpit/tests/how/page.ssr.test.ts` pinned "reports a person has approved go out at …", which is no longer the whole truth.

**Mutations,** each against `tests/reports/unattended.test.ts`, the file restored after:

| Mutant                                          | Result       |
| ----------------------------------------------- | ------------ |
| a report with a note sends                      | red, 4 tests |
| a first report sends                            | red, 2 tests |
| a hidden analytics block sends                  | red, 4 tests |
| an override sends                               | red, 6 tests |
| a clean report sends before its due date        | red, 1 test  |
| a site with frequency None (Vida's) sends       | red, 1 test  |
| an August test send counts as an earlier report | red, 1 test  |
| a report whose cycle moved on sends             | red, 3 tests |
| a report over a week late sends                 | red, 1 test  |
| an unsent approval from an earlier run stands   | red, 1 test  |
