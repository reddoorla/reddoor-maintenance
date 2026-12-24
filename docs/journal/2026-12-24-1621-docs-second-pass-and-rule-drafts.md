# 2026-12-24: the plain docs' second pass, and three rule drafts left for the operator

Landed in reddoorla/reddoor-maintenance (this PR), on findings O01-07 and O01-11 of the Reddoor-wide review in the workspace. It corrects what reddoorla/reddoor-maintenance#2419 left: `README.md`, `docs/SETUP.md`, `docs/runbooks/continuity.md`, `docs/runbooks/prismic-model-delivery.md`, and the comments in `netlify.toml` and `tsup.config.ts`.

**Rule text is not in this PR.** `CLAUDE.md`, `AUTONOMY.md` and `.claude/settings.json` are the operator's to land, so each change is its own open PR: reddoorla/reddoor-maintenance#2439 (the work list, promotions, two Prismic facts), #2440 (own picks and round budgets) and #2441 (the deny list). The home base's half is a branch there, not a push to its `main`.

**Correcting the docs put three new false lines in them.** The first review round read every changed sentence against `src/` and found four majors, three of them mine:

- I had deleted the Mailchimp API key from SETUP's list of settings the operator can edit. It is editable.
- I described the form end-to-end audit as running by default. It runs only with `REDDOOR_FORM_E2E_LIVE=1`.
- I said a fleet site that cannot be cloned is an error. It is skipped and named in the output.

The fourth sat beside an edit of mine: the order and levels in continuity.md's Needs-you list did not match the feed, and I had updated only the line numbers. A corrected sentence needs the same check against the code as the one it replaces.

**The fix was wrong twice too.** Round 2 found that my corrected `GH_TOKEN` row gave a scope too narrow for two dispatch buttons (Trigger Renovate acts on the site's repo, the prospect audit on a private one), and that my sentence on vulnerabilities in the feed described a state the code cannot reach. The row now names every repo. The sentence now points at `src/alerts/waiting.ts` instead of restating it, because the rules there have several cases and a summary of them had already failed twice.

**Left alone, on purpose.** SETUP's launch section does not mention the readiness gate, README does not list five `prospect-audit` flags, and SETUP's table list omits `fleet_daily`, `cockpit_version` and `report_test_sends`. These are gaps, not false lines, and the findings named false lines. No mutations: prose and comments only.

Usage: recorded in the workspace journal entry for this work.
