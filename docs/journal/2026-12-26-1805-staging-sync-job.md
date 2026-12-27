# 2026-12-26: a job that keeps `staging` level with `main`

Landed in reddoorla/reddoor-maintenance#2461 (reddoorla/reddoor-maintenance#2460, the sync half of R64). No site called it when it landed; reddoorla/alamo-anatomy is the trial, and the fleet waits for the operator's yes after it.

Renovate merges patches and minors straight into `main`, and `main` takes only an up-to-date branch. So each of those merges puts an open promotion PR out of date until a person runs `staging-bring-main.mjs`. On the morning this was written that was alamo-anatomy#140, brought level by hand in alamo-anatomy#141, and within minutes the promotion itself, once merged, had left `staging` one commit behind again. The job does those same steps on every push to `main`.

**Why three commands and not one.** `prepare` runs the site's pnpm and is given no token. `land` has the Renovate app's, minted only once `prepare` has something to land, because a PR opened with `GITHUB_TOKEN` starts no CI. `report` has the job's own token and loads nothing outside Node, so a failed install still ends in an issue. One job is not a wall between them against hostile code, and the comments say so.

**Why a site calls it at `@main`.** A fix then needs no PR per site. Renovate would pin that to a commit, so a site also needs the `packageRules` entry in the runbook.

**The merge was right early; the notification took six rounds.** After round 2 no review found anything wrong in what is merged or when. What kept failing was one small question: is this the same failure as last time, or should the operator be told again? The first answer stripped PR numbers and shas from the text and compared the rest.

- Stripping every number in a path made conflicts in `1.jpg` and `2.jpg` read as one.
- Stripping only PR paths still took `20261001.jpg` for a sha.
- So the stripping was cut. The kind of failure is compared, and for a conflict its list of files, exactly.
- That brought back one the stripping had hidden: where `main` has a file and `staging` a folder of the same name, git lists the file as `<path>~<main's sha>`, so one conflict looked new on every push. The sha is now dropped where the list is made.

A rule that recognises noise by its shape keeps meeting real names of that shape. Comparing only what is known to be stable was shorter.

**Cut: the job deletes no branch.** It used to delete the branch of a PR it closed. A fix pushed in that second would have gone with it, and re-reading the PR first does not help, because GitHub stops updating a closed PR's head. A leftover `staging-sync/` branch costs nothing.

**Beliefs corrected.**

- `actions/checkout` given the event's commit moves `origin/main` back to that commit, even with full history. Re-running an old run would have called `staging` level with an old `main`. The job checks out `main` by name.
- A PR merged by hand is not proof that `main` arrived: a squash leaves it out. The job asks GitHub to compare the two.

**The stop.** Five rounds each had a reproduced defect, so the operator was asked; he gave it up to two more on the last fix alone, or $5, then land (the workspace's `decisions/2026-12-26-1636-r64-staging-sync-round-stop.md`). Round 6 found one more of the same kind: git quotes a non-ASCII name, so in `"caf\303\251~<sha>"` the sha is not at the end and stayed. The list is now stripped wherever the sha stands, and sorted. Round 7 ran 34 kinds of conflict through eight pushes each on real repos, got one text for each, and was clean.

**Not proven here.** That the app's token can push, through git, a branch that carries a workflow-file change, and that `job.workflow_sha` names this repo's commit on a real runner. The trial's first run shows both.

Usage: $21.95, 99190/259037 tokens, 22678971/2157185 cache, rate limit allowed. This covers the session up to the landing, not the trial.
