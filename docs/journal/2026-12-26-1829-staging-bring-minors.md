# 2026-12-26: staging-bring minors from #2021's reviews (#2023, #2024, #2025)

Landed on branch `claude/ic-staging-bring` in reddoorla/reddoor-maintenance, for the PR that carries it. Covers `scripts/staging-bring-main.mjs`, its tests and mutants, and the runbook sentence on the nested check.

**#2023, test gaps.** `patches/**`, `.npmrc` and `.pnpmfile.cjs`/`.mjs` were named as resolution inputs but no test reached them. Each now has a seeding test and a mutant that drops it from the list, and every one is red. The `aliasOfAnother` guard was the one open question. pnpm 10.28, which was the only pnpm this session could run, writes an npm: alias as `version: pkg@x.y.z` with the same package in the edge, so the guard could only fire on hand-written input. It is removed, with M36. The alias test now uses pnpm's shape, and M37 and M15 were retargeted at the range filter that replaced it.

**#2024, clearer exit 2.** The skip reason names the differing files from `git diff --cached --name-only`. A dependent the merge put back is no longer silent about its own dependencies: `rolldown` 1.3.0 became 1.2.16 on the 11-10 Alamo merge, and `@oxc-project/types` 0.157.0 became 0.156.0 under it, so that put-back is now named with the 15 `@rolldown/binding-*` entries. The Alamo refusal is unchanged; its list grows from three packages to nineteen. That test's expectation changed to match. `Regression.side` and the `sides` argument are typed `main | staging`.

**#2025, residual edges.** Done: pnpm 8's leading `/` is stripped from an alias version, with a test whose merged lockfile keeps a newer copy so only the edge can show the put-back. The exit-2 refusal now says a put-back may be a dependent that pins an older patch on purpose, and points at the runbook's exit-2 steps.

**#2025 item (1), the cross-major rule, landed on a second try.** A bumped dependent whose dependency drops to a lower major is now a put-back, unless an override names that dependency in either lockfile. The first attempt had no override check, so it turned the round-8 test red, and I reverted it without reading why. That test's override is `uuid@<11.1.1`, which names uuid, so the exemption covers it and the test is unchanged and green. Override keys are read by their package: the last `>` part with the range cut off, so `dep@1>lib@<3` is lib and `x@>=1` is not a separator. The refusal says the dependent may truly ask for the lower major. Fixtures whose verdict changed: 0.

Usage: see ledger, session `session_013FT5PBnhxfAawUbij3fMTC`
