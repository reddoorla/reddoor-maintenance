# 2026-12-23: the Google Indexed row shows only on a pass

Landed in reddoorla/reddoor-maintenance (this PR), on the operator's answer Q1 part 1 in the workspace's `decisions/2026-12-23-1643-reddoor-wide-review-answers.md` (findings C01-01 and F02-25 of the Reddoor-wide review).

Every checklist row in the client email is drawn with a check mark, and until now only `n/a` evidence dropped a row. For the five gated rows the send gate stops a failing one. Google Indexed is advisory on a Maintenance report, so nothing stopped it: a client got a check beside "Google Indexed" when the evidence was a fail, an unknown or absent. The row now needs a `pass`. The rule sits in `shownChecklistLabels`, so it covers the "Page 1 Google Result (#n)" form of the row and the Testing report, which carries the same maintenance list.

What the check measures is unchanged: page-1 ranking for one query, not indexing. Q1 part 2 (URL Inspection and the missing Search Console properties) is separate work.

**Test changes.** Four assertions pinned a Google row drawn with no evidence, which is the behaviour the brief reverses. `maintenance-email-na-rows` "no evidence at all" now expects 12 rows without Google. Two cases in `render.test.ts` and one in `send/orchestrate.test.ts` now carry a passing record; their assertions are unchanged.

**Mutations,** run by hand against `maintenance-email-na-rows`, `render` and `send/orchestrate`, the file restored after each:

| Mutant                                    | Result       |
| ----------------------------------------- | ------------ |
| M1: the old `n/a`-only rule for every row | red, 7 tests |
| M2: Google hidden on fail and `n/a` only  | red, 5 tests |
| M3: a missing record still shows          | red, 3 tests |
| M4: unknown still shows                   | red, 2 tests |
| M5: pass-only applied to every row        | red, 6 tests |

M2 was counted on `maintenance-email-na-rows` alone. Its first run printed nothing, because a shell escape left invalid TypeScript in the file; it was rerun, not counted as a kill.

Usage: recorded in the workspace journal entry for this work.
