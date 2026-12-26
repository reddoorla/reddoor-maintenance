# 2026-12-26: the maintenance scripts package lands as one PR (issue cleanup 3)

Landed in reddoorla/reddoor-maintenance. It closes 48 issues. Each of the twelve branches has its own entry beside this one; this entry is about the last review rounds and the merge.

**Why one PR.** `main` moved about every 20 minutes and one CI run took as long, so branches landing one at a time kept falling behind. The lead asked for one PR per package. The cost is that undoing one topic later is a revert by hand. The twelve branches shared four files and merged with no conflict. The two real clashes were both with #2461 and invisible to git: its fake GitHub lacked the commit lists `land-prs` now reads (the tests showed it), and its lockfile fixture had a plain string where `staging-bring-main` now has a narrower type (only `tsc` showed it).

**What the last rounds found.** Most findings were effects of the fix before:

- `fleet_daily`: the round-1 fix refused every `running` step over a finished one, so a slow re-run was lost. The round-2 fix let it through everywhere, and an older night then stayed `running` for good, because only the newest earlier row is ever filled. The rule that ended it is shorter than either: an older night takes no `running` step.
- The bake-off's answer-key check: a fixer added an exemption for piped commands that nobody had asked for. It hid `grep -rn x | head`, the search the issue was about. It was deleted, and the false flag it had avoided is written down instead.
- `land-prs`: making every matcher's argument a value flagged a template string moved unchanged with its test.
- `staging-bring-main`: the lower-major rule refused a version that staging already held.

**Beliefs corrected.** The hand-off said the `land-prs` gate gained 46 reasons over 400 commits. An independent replay counted 124, in 22 files, over the newest 400, with none lost. The question it raised, whether a changed closing line makes routine edits need a note, came out as 0 of 900 commits.

**Instruments that failed first.** Clearing credentials from the environment by matching `_KEY` also removed git's own `GIT_CONFIG_KEY_0`, and the snapshot check failed for that and nothing else. A test run started without `pnpm` finds pnpm 10 on this container's path, and one bake-off test then fails.

**Left open.** #2498: on a local database file, three writes can still be lost after a lock of more than a second. #1897 waits for the `main-gate.yml` rollout.

<<<<<<< HEAD
=======
CI found two things the local runs could not. The bake-off's store test had nothing to install, and with `CI=true` pnpm 11 then stops early and makes no store (pnpm 12 makes it); its fixture now has a dependency. Then, on pnpm 12.10, a host with no sandbox (an Actions runner) reinstalled the scored tree from pnpm's default store before each gate: the dependency check was off only inside the box. It is off everywhere now. To see what CI sees, run the bake-off tests with `CI=true` and an `unshare` that fails first on the PATH.

>>>>>>> origin/main
Usage: see ledger, session_013FT5PDU7pXwK6rrcsy8JYM
