# 2026-12-26: the nightlies say what they did not measure

Landed with 25 issues of the cleanup's `maint-nightlies` package and the live-runner split (its own entry, `2026-12-26-2043-split-live-runner.md`; reddoorla/reddoor-maintenance#2502 was folded in here).

**The protection audit.** The actions gate read only the default branch, so a `pull_request_target` workflow that existed on `staging` alone was never seen, although `staging` is where `claude/` and Renovate PRs land. It now reads `staging` and Renovate's own base branches. It also says three things it used to pass over: runs held for approval, open PRs still without a required check after the fault behind it was fixed (31 of them on 12-06), and every fix a file needs instead of the first one it met. A plain job called `ci` in another file no longer counts as the poster of `ci / ci`.

**A timed-out audit could leave the run green**, because the fail step asked for `failure` and a step that hits its limit may report something else. It now asks for anything but success or skipped. Nobody has seen what Actions reports on a real timeout; the condition covers both answers.

**The uptime alarm stays Broken for one dead sitemap page** (the operator, 2026-10-27) and now names the page. **A Search Console re-check that has stopped writing gets a digest line after three days** (the operator, 2026-10-26).

**Review round 1 caught the alarm being false.** Three reviewers of three found the same defect: the re-check skips a site that opted out of Search Console and never stamps it again, so accepting the gap would have started a permanent alarm pointing at a healthy step. The first version's comment even claimed the re-check stamps every row. The same round found that one newcomer with two fork PRs could have turned a healthy repo red, since GitHub holds a newcomer's runs by default. Only the repo's own branches count now, and a held fork PR shows in the waiting-PR note instead.

**The first runbook check would have failed a working gate.** It asked for `success` on any PR into `main`, and `main-gate` refuses every head but `staging` and a qualifying Renovate branch.

**Naming all the failing pages was too much.** Three URLs pushed "(+1 more)" off the end of the digest's subject line, so the title names the first page and says there are others. All of them are stored.

**Not done here.** The waiting-PR note is only in the audit's log when the row is otherwise clean, because the tracking issue copies gap lines. Making it a gap would red the row for a PR pushed a minute ago. #898 (Renovate's schedule) moved to the fleet package.

**Two reviews of the hold rule, and one real miss each.** Round 2 found that the hold was still missed when a held branch was also the one failing to start; round 3 ran 568,420 made-up run lists against the last version and found wording only.

**A clean merge was not a working one.** #2501 changed which night a run belongs to and added a list of the vitest commands workflows may run. Neither touched the same lines as this branch, and together they broke five tests here.

**Honest accounting of the mutation run.** A first run of the re-pointed mutants ended in seconds with exit 0 at the outer shell: every one had been refused, because linked `node_modules` made the tree dirty. The rerun from a clean worktree is the one in the PR. It also had one survivor: no test held a night that looks like a date and is none. It has one now.

Usage: see ledger, session_013FT5PC2o3GdUCCpYLM6agR
