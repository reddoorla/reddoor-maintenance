# 2026-12-14 — The match-harness recipe carries the scroll page time (#2381)

Landed in reddoorla/reddoor-maintenance#2381, regenerated from reddoorla/the-tower-burbank#20.

**Why.** page-diff scrolls with the page clock paused unless it is told otherwise. Blux arms its photo loader from a 200ms scroll debounce and reveals `.block-effects` from timers, so on the live Tower the gate's capture loaded 5 of 41 photos at 1440 (4 of 41 at 390). Every band below the hero was compared with a blank. claude-skills#30 (`c3a80da`) added `page-diff --scroll-page-time`, and at 250ms per step the reference loads 41 of 41 photos and 12 of 12 reveals at 1440, 900, 834 and 390. This change lets a site's `harness.json` carry that setting, so the Pointe, the Pinnacle, Media Studios, Portfolio and FIT can have it too.

**Where it lives was a correction.** The brief said to put it in the Blux starter. The starter has no `matching/` at all. The Tower's `harness.mjs` and `gate.sh` were byte-identical to this recipe's template, and the template is copied from a site checkout by `scripts/gen-match-harness-template.mjs`. So the operator's answer (the home base's `decisions/2026-12-14-2100-p1-145-scroll-page-time-where-it-lives.md`, (a)) was: the Tower first, then this recipe regenerated from the Tower tree, and no starter change. The generator took `/home/user/the-tower-burbank` as its source. The v0.124.0 bodies (unchanged since v0.96.0, checked against every tag) went into `scripts/match-harness-previous/0.124.0/`. In review, a simulated upgrade from each of the 41 tags since v0.95.0 replaced cleanly, and a one-line hand edit was still flagged.

**Four rounds on the Tower before these bytes came here, three of them dirty, and two of those caused by the previous fix.**

- Round 1: `strikes.mjs` still counted the runs the gate refused. A configured `pinState` was counted as evidence and never shown in the gate's output, so the pin setting was cut.
- Round 2: the cut had also removed the only refusal of a pinned run. A `--pin-state` probe that deleted the hero scored 6/6 with "Backlog is empty". Strikes was then redesigned to ask `uncountable()` instead of keeping its own list.
- Round 3: that redesign exempted "schema". `uncountable()` returns "schema" before every other arm, so every pre-#30 report, the very reports with no scroll page time, was waved through again. The one-line fix asks as if the report were at the current schema.
- Round 4: clean.

The lesson worth keeping: each fix was right about the defect in front of it and wrong about the code it reached. The schema early-return was one file away in both rounds.

**Measured on the Tower.** With these bodies on a local merge of #20 and P5 (#19): `page-diff — FAIL  (threshold=0.1, scroll-page-time=250ms x 80 steps)`, 36 of 56 regions passing, every failure on the site's ACCEPTED list. The diagnostic runs before it read 30 and 32 of 56. The gallery passes now because the clock stays frozen, so both sliders hold slide 1.

**Tests.** 29 recipe tests and 3 CLI tests. Nine mutations, each red: the scroll arm, the steps arm, the pin arm, strikes' predicate, the flag pass-through, the old-page-diff preflight, `--env` failure, key order, the CLI's negative check. `pnpm verify`: 15753 passed.

**Left open.** #2380: `next.mjs` drops an other-scroll-time run without naming why. #2382: `--scroll-page-time` silently does nothing on an installed site, the same as `--matrix` and `--cand`. Each existing Blux site still needs its own one-line `harness.json` PR after the release, which is the operator's to merge.

Usage: $24.18, 6619/210499 tokens, 67185547/1061875 cache, rate limit allowed (session_013FT5PGafYxHxHUbWDWk6xt, cumulative, covering the Tower PR and this one).
