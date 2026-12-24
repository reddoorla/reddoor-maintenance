# 2026-12-24: Engaged visits leave out Reddoor's own nightly

Landed in reddoorla/reddoor-maintenance (this PR, #2433), on the operator's answer Q3 of the Reddoor-wide review (row R21, workspace `decisions/2026-12-23-1643-reddoor-wide-review-answers.md`).

The nightly audits load every site in a real browser, and the tag counted those loads as visits. The P1-73 switch to engaged sessions was meant to shed bot noise and did not shed ours: our audits stay on a page longer than 10 seconds, so GA4 calls them engaged. On 1836dig 17 of 23 engaged sessions in 30 days were ours.

`fetchReportVisits` now drops a session when three things hold together: one of the three monitor screens, 10pm to midnight Pacific, and Direct. Two of those screens are an iPhone 14 and a Pixel 7, so a size alone would drop real visitors. reddoorla.com is the control: 79 engaged before and after, although 7 of the 79 were on those screens.

**Measured** with the old and new production code on 2026-12-24, current window (11-24 to 12-23), then the one before:

| Site      | Current   | Previous  |
| --------- | --------- | --------- |
| reddoorla | 79 → 79   | 52 → 52   |
| 1836dig   | 23 → 6    | 12 → 2    |
| LAHI      | 10 → 4    | 7 → 0     |
| CalTex    | 27 → 15   | 10 → 8    |
| Vida      | 30 → 19   | 34 → 29   |
| ERP       | 265 → 253 | 216 → 197 |

Nine properties did not change at all.

**The hour is the trap.** GA4 cuts `hour` in the property's own timezone. All 25 fleet properties are Pacific today, so filtering on `hour` 22 and 23 would have passed every check and gone wrong on the first property set to anything else. The filter names `dateHour` values instead, worked out from the Pacific instants, so 10pm is 10pm Pacific on both sides of a daylight-saving change. The nightly itself is not: its clock is UTC, so in daylight time it starts at 11:07pm and its last audits can run past midnight and stay counted. The window is the operator's wording, and today only the days before 11-01 are affected.

**Left alone on purpose.** `fetchPeriodUsers` and `fetchDailyEngaged` still count everything: the first feeds the analytics audit and `launch-check`, the second the operator's own traffic block, and neither reaches a client. So the cockpit's "engaged visits" still includes our nightly and a report's does not. No stored report was rewritten, so a report drafted before this keeps its number.

This filter is temporary. Once every site carries the release that stops the audits sending hits (#2432) and a report's comparison window starts after that, it can go.

**A zero that used to mean something else.** The report hides its count when the previous period is 0, because that meant the tag had not collected for a full window (#568). On the window measured above, LAHI's previous period is 0 because all 7 visits were ours, and review rightly asked whether its January report would lose the Analytics block. It does not: on its draft dates (12-31 to 01-08) the filtered previous period is 2 or 3. The rule's edge is #2451.

**Test changes.** "reads the property's timezone, then counts engaged sessions" still checks the whole filter, which now also carries the monitor exclusion. My first version checked only the hostname part, and a review mutant that also dropped every Referral session passed it.

**Mutations,** run against `tests/reports/ga/client.test.ts`, the file restored after each:

| Mutant                                             | Result       |
| -------------------------------------------------- | ------------ |
| The three conditions joined by OR                  | red, 6 tests |
| The window in UTC                                  | red, 8 tests |
| The property's own 10pm instead of Pacific's       | red, 2 tests |
| Direct condition dropped                           | red, 3 tests |
| Screen condition dropped                           | red, 4 tests |
| Hour condition dropped                             | red, 4 tests |
| Previous window filtered by the current one's days | red, 2 tests  |
| Filter not sent                                    | red, 7 tests |
| 412x915 left out                                   | red, 2 tests  |

Usage: recorded in the workspace journal entry for this work.
