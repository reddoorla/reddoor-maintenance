# 2026-12-22 — `report` refuses `--preview` beside a fleet mode instead of ignoring it

Landed in reddoorla/reddoor-maintenance (this PR), from slice O01 of the Reddoor-wide review (workspace `audits/2026-12-22-reddoor-wide-review/O01/findings.md`, O01-01).

`runReportCommand` picks a mode by precedence: the `--test-*` flags, `--digest`, `--send-ready`, `--rerender`, `--due`, then a slug. `--preview`, `--enrich` and `--type` were read only in the slug branch. A CLI probe with an empty environment ran `report --due --preview` and landed in the drafting path ("schedule-mirror unavailable…"), not the preview. By the same chain `report --send-ready --preview` sends every approved report, though help calls `--preview` a "dry run … never touches the store". An agent adding `--preview` to be safe got the opposite. Now a fleet mode beside `--preview`, `--enrich`, `--type` or a `<slug>` is a usage error, exit 2, before any store opens.

**Tried and cut: refusing two fleet modes together.** The first version also refused `--digest --due`. `tests/cli/report-digest.test.ts:33` pins that pair on purpose ("takes precedence over --due so the daily workflow can run both as separate invocations"). Changing it would edit an existing assertion and reopen a choice someone made, so the rule was removed and the precedence between fleet modes is as it was. Two fleet modes together still run only the first; that drops work, it does not do extra. It is in the finding as open.

**Corrected on contact.** The plan exempted `--rerender` from the slug rule in case it used the positional. It does not (`--rerender <reportId>` carries its own value), so the rule covers all four modes. No workflow passes a combination this refuses: `daily-reports.yml` runs `report "$slug" --preview --enrich`, `report --due`, `report --send-ready` and `report --digest` as separate calls, and `report-rerender.yml` runs `report --rerender "$REPORT_ID"`.

**Mutations,** each run by hand against `tests/cli/report-command.test.ts` on the final code, the file restored and compared after each:

| Mutant                                                    | Result       |
| --------------------------------------------------------- | ------------ |
| M1: the `--preview`/`--enrich`/`--type` check never fires | red, 4 tests |
| M3: the slug check never fires                            | red, 1 test  |
| M4: `--send-ready` left out of the fleet list             | red, 2 tests |
| M5: `--type` dropped from the check                       | red, 1 test  |

The six `report` test files and `tests/build/daily-reports-blind-gates.test.ts` pass (137 tests).

Usage: recorded in the workspace journal entry for slice O01.
