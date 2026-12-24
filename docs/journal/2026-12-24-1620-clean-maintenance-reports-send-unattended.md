# 2026-12-24: a clean Maintenance report sends on its due date with no click

Landed in reddoorla/reddoor-maintenance (this PR), R19 of the operator's 2026-12-23 answers (#2429).

A Maintenance report with no blockers now sends on its due date without the approval click. The click stays for the four cases he named: a report with a note, an override, a site's first report, and a hidden analytics block. The decision lives in `src/reports/unattended.ts` and runs inside `report --send-ready`, just before the send reads its queue. It writes the ordinary approval, named "unattended: clean on its due date", so every gate the send already has still applies and there is no second send path.

**Why at the send, not at the draft.** A draft can be a week old by its due date and nothing refreshes it in between. The run re-ticks the evidence and scores and re-renders the body first, then judges the refreshed row, so a check that failed since the draft keeps the click. It does not re-measure analytics: the send step holds no Google credentials.

**What else keeps the click.** Four more cases are not "a clean report on a running schedule": a type other than Maintenance, a row with no due date, a site that is not maintained or whose frequency is None, and a report whose approval he took back himself. A take-back by the nightly, for a moved due date, does not hold it. A subject override counts as an override. The approval is one conditioned write, so a note, a withdraw or a moved date that lands while the run works wins.

**Measured** against the live store on 12-24, read-only, with each site's last analytics figures and today's health. Of the 18 sites with a next Maintenance date, 3 would send on their own today (ERP Industrials, CalTex, MSOT). Five are held only by today's open vulnerabilities (Vineyard, Espada, Revogen, Beachfront Dentistry, Reddoor) and would go once those clear. Five are first reports (both Williamsons, Roalson Interests, Mantis Landscaping, Julia Johnson). Five have a hidden analytics block (Sonder, LA Homelessness Initiative, Data Dynamiq, 1836dig, 29 Navy).

**What he sees.** The morning digest and the site page say "no click needed: sends on its own <day>" on such a draft. Adding a note keeps it waiting, and withdrawing skips the cycle. The overview's "approved by one of us first" count leaves these out, since nobody did.

**Assertions changed.** Two in `cockpit/tests/how/page.ssr.test.ts` pinned "reports a person has approved go out at …", which is no longer the whole truth.

**Mutations,** each against `tests/reports/unattended.test.ts`, the file restored after:

| Mutant                                    | Result       |
| ----------------------------------------- | ------------ |
| a report with a note sends                | red          |
| a first report sends                      | red, 2 tests |
| a hidden analytics block sends            | red, 4 tests |
| an override sends                         | red, 6 tests |
| a clean report sends before its due date  | red, 1 test  |
| a site with frequency None (Vida's) sends | red, 2 tests |
