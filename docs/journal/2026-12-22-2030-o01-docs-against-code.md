# 2026-12-22 — seven doc statements the code contradicts, corrected

Landed in reddoorla/reddoor-maintenance (this PR), from slice O01 of the Reddoor-wide review (workspace `audits/2026-12-22-reddoor-wide-review/O01/findings.md`, O01-07 and O01-11).

Two read-only passes compared the docs with the code at `172cc4a0`: about 125 claims in `README.md` and `docs/SETUP.md` (25 wrong), and about 330 in the runbooks, rule files and config comments (18 wrong). This PR fixes the seven with the worst consequence for someone operating the system from the docs, in 56 changed lines. Each code fact was re-read at its source line before the sentence was written.

- **The nightly schedule.** SETUP gave six workflows their own cron times (`0 5`, `0 6`, `0 8`, `23 9`, `0 10`, `15 10`). Five have had no cron since the conductor: `fleet-nightly` dispatches them in order, started at 06:07 UTC by the Netlify `nightly-clock` function, and the report send is a second Netlify clock at 16:07 UTC. A person debugging "no drafts this morning" was sent to the wrong workflow at the wrong hour. `continuity.md` gave the digest a 09:23 UTC run that does not exist.
- **`GH_TOKEN` on the Netlify site** was described as a token for dashboard buttons. Both clocks read it; without it the nightly and the client send never start from their clocks.
- **Cockpit sign-in** was described as Basic auth on `DASHBOARD_PASSWORD` in SETUP and `continuity.md`. It is Google sign-in on an allowlist, production refuses the password once Google is configured, and the four variables sign-in needs appeared in neither README, SETUP nor any runbook.
- **`prismic-model-delivery.md` §8** called `fileContentsOnBranch` "verified, unfixed" for collapsing every `gh` failure to "absent". It returns `null` only on `HTTP 404` now and throws otherwise (a 404 for a repo the token cannot see, or a missing branch, still reads as absent; the review caught the first wording overclaiming).
- **Turnstile.** `continuity.md` and the top of `turnstile-widgets.md` said no automated check sees a mis-hostnamed widget; `form-e2e` has written a `fail` on error 110200 since 09-04, which the runbook's own later section says.
- **README** called the Netlify build "functions-only"; `netlify.toml` builds the cockpit.

**The evidence was wrong in three small places,** found on re-reading: "six sweeps" was five rows (`fleet-db-backup` was already right); `form-e2e.ts:451` should have been `:534`; two `require.ts` ranges were a line off.

**Left wrong, for a later pass** (the budget was about 50 lines): `docs/SETUP.md:51,182,259` (the `DASHBOARD_PASSWORD` rows), `:52,186` (`GH_TOKEN` as the dashboard buttons' token) and `README.md:655,659` still present them the old way, and Phase 5's env table lists none of the four Google variables; `fleet-prismic-sync.yml` has no row in SETUP's table; README documents 18 of the CLI's 42 commands (O01-08). `CLAUDE.md` and `AUTONOMY.md` have four factual slips too (O01-10); they are the operator's files and are not touched here.

No test pins any sentence changed: `tests/docs` and the 11 other test files that read these docs pass (399 passed, 3 skipped).

Usage: recorded in the workspace journal entry for slice O01.
