# 2026-12-24 — Columns for a site's plan, and none for an amount (B01-01, B03-04, roadmap R6)

Nothing in the fleet database said which plan a site is on. `sites` now has four columns for it (migrations 0070 to 0073): `plan_name`, `plan_addons`, `plan_period`, `billing_state`. The two findings each named some of them. One also asked for a fee column, and that one is left out on purpose: the operator chose a plan name per site, amounts left out.

Every site starts empty, and the operator fills them on the site's cockpit page under Site details. The values live only in the private database and never in this repo, which is public. The name is free text because the tiers have no names yet. The add-ons are a comma-separated box stored as a JSON list, so a reader can ask "does this site have it" without parsing prose. `billing_state` is a closed list, because its point is that code can branch on it. An unfilled select shows "— select —" and stays NULL, which reads as "nobody has said". Once picked, a period or a billing state can be changed but not cleared from the cockpit, as every other select there works; the review raised it and it is filed as its own issue. Nothing reads the columns yet.

The review counted 39 columns on `sites`. The live table had 38 this morning (`pragma_table_info`, 8:14am PT), and no migration has dropped one since, so 39 was a miscount; the point it supported, that none of them holds a plan, stands.

`db migrate` has no dry run, so the rehearsal was a scratch file built from the live database's own DDL and migration markers, with none of its rows: 38 columns before, 42 after, none lost. The test does the same from the migration list with a row in the table, and goes red if a plan migration drops, renames or defaults anything.

Usage: not readable (`get_session` returned no usage figures before the session's first turn ended).
