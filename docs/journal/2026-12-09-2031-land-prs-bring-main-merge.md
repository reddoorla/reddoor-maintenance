# 2026-12-09: land-prs merges a bring-main PR with a merge commit, or stops

The operator's ask (12-09): "Make land-prs refuse to squash a bring-main PR." Landed in this PR.

## Why

On 12-09, during P1-141 (the workspace's `journal/2026-12-09-1925-p1-141-a11y-fixes-on-production.md`), a worker landed reddoorla/data-dynamiq#126 with `land-prs 126 --repo reddoorla/data-dynamiq --base staging`. That PR was a bring-main from `staging-bring-main.mjs`. land-prs picked squash, because staging allows it and squash is its first choice, and `--dry-run` showed `method=squash` with nothing to stop it. A squash keeps the merged tree but drops `main` as a parent, so `main` was still not an ancestor of `staging` and the promotion PR still conflicted on `pnpm-lock.yaml`. It was redone by hand as data-dynamiq#127 (`PUT pulls/127/merge merge_method=merge`). caltex-landing#88 had gone the same way on 10-19. The runbook said "merge this one by hand", and that sentence was the only guard.

Now land-prs reads, for any PR into `staging`, whether the head carries a commit of `main` that `staging` lacks. It takes the merge base from `compare/main...<head>` and asks `compare/staging...<merge base>`: `ahead` or `diverged` means yes. A yes merges with `merge_method=merge`, pinned to the gated head, or stops when the repo or a ruleset forbids merge commits: before any check is watched, or before the merge if a push made the head one during the wait. A PR into any other base makes no extra call and keeps today's choice; a PR into `staging` that brings nothing from `main` makes two reads and keeps it too. A feature branch into `staging` cut from `main` also reads as carrying `main`'s commits and merges with a merge commit, which is harmless: a squash would drop that ancestry the same way. If the head moves during the checks wait, the method is picked again for the head that merges.

## Told by structure, not by name

The script's default branch is `claude/main-into-staging-<stamp>`, but a name test would miss three real paths. The script takes `--branch`, and the runbook tells a re-run to use it. The runbook's by-hand lockfile path names its own branch. And data-dynamiq#115, a real bring-main ("Merge main into staging", parents staging `e739d81` and main `0591307`), was named `claude/p1-125-main-into-staging`. It was merged correctly by hand. I used the merge base rather than "main's tip among the head's parents" because `main` moves on after the script runs (a fast-track lands), and the head still carries what it brought.

## Measured

- **The API reads as planned, on pinned shas.** With `main` pinned to each bring-main's second parent and `staging` to its first, the check answered `diverged` for #127, #126 and #115. Today's live tips give the controls: a head at staging's tip reads `identical` (not a bring-main), and a head at main's tip reads `ahead` (a bring-main).
- **Live, through the real code** (`landPrs --dry-run`, real `gh`, only `GET pulls/N` swapped for a probe PR into data-dynamiq's `staging`): head = main's tip `f6ba7d2` printed `bring-main: … carries main's f6ba7d2, which staging lacks` and `method=merge`. Head = staging's tip `4b96887` printed `method=squash`, today's choice.
- **Tests:** 9 new cases. Before the code, 7 were red; the 2 that check every other PR keeps today's choice were green, as they should be. All 238 pass after the change. **Mutants:** 9 named before the code (BM1 to BM9), all red; the table is in the PR body.

## Corrected on contact

My first replay pinned `main` and `staging` with `commits?sha=<branch>&until=<a minute before the merge>`, and it called every PR, bring-mains included, "not a bring-main". That endpoint walks today's branch history, and today's `main` holds every staging commit promoted since. For #127 it returned the head `bb39678` itself, which reached `main` in a later promotion. The instrument was wrong, not the check. Pinning to the bring-mains' own parents is what proved it.

## Not done here

land-prs still does not check that `staging`'s live tip is the sha the script printed (the head's first parent); the runbook keeps that as a manual read before merging. It is cheap to add (`GET branches/staging` against the head's first parent), but it is a second rule, so it is not folded in.

## Review

Round 1 (Opus, four lenses: correctness, failure handling, tests, docs) was clean: 4 minors and 2 nits, nothing above minor. Folded in: three places said a stop always came "before any check is watched", which a scratch test showed is false when a push turns the head into a bring-main mid-wait (the stop then comes before the merge, still never a squash); the journal's "any other PR makes no extra call" was wrong for non-bring-main PRs into `staging`; CLAUDE.md's wording was looser than the code; and a feature branch into `staging` cut from `main` now merges with a merge commit too, which is said. Filed as reddoorla/reddoor-maintenance#2360: a criss-cross merge base can in theory hide a bring-main (the flow prevents its precondition), and there is no test of the BEHIND-then-update-branch path.
