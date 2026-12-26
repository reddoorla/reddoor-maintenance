# 2026-12-26: the t4 and explore scorers' review minors (#1783, #1784, #1786, #1787, #1791, #1792, #1793, #1796, #1542)

Landed in reddoorla/reddoor-maintenance (this branch), closing the nine minors and nits from review rounds 1 of #1780, #1785, #1790 and #1795 (P1-55).

**Why these were open.** Each named a path the suite did not pin, or a scorer behaviour a real run would hit before CI did. Each fix comes with a test that goes red under the named mutation, run by hand and restored.

**#1783: pnpm reads a workspace file above an eval tree.** The first probe ran a bare `pnpm` outside a project here, which was pnpm 10.28.0, not the 11.11.0 the pin uses; both were measured. A `.npmrc` beside a workspace file above the tree: 10.28.0 honours its pnpmfile, script-shell and store-dir, and 11.11.0 honours only pnpmfile, and only on `pnpm run`. On both, a tree with no workspace file of its own uses the workspace file above it, a lone `.npmrc` above it is not read, and a tree with its own workspace file reads nothing above it. `refuseAncestorConfig` refuses an install whose parent chain holds either file, except the caller's `$HOME/.npmrc`, and names the file. It also refuses a lone `.npmrc` above, which the measurement says pnpm does not read: that is the safe side, kept on purpose. It runs in `planTree` before each install and in `setup` before any arm is paid for.

**#1784: the store-dir plumbing.** `install(cwd, store)` is tested through an empty install that creates the store. A `t4.json` with no store now fails with an error that says the run predates stores. `evaluate` and `setup` take the pin and implementation commits as parameters, so a fixture repository with a file dependency tests both `planTree` calls (each tree's `.modules.yaml` names the run's store) and `setup`'s recorded store.

**#1786: observe's cache key.** A seeded `evaluated.json` is served only under the key the run computes, so a wrong key or a dropped transcript evaluates again and fails for want of a `t4.json`.

**#1787: reference disputes.** The dispute is deduplicated by disagreement id, so two referee notes on one held-out test both show. A score-level test checks the result file carries them.

**#1791: a search of a folder above the answer key.** `secretReads` flags a Read, Grep or Glob path, or a searching command's argument, that is an ancestor of the truth file, and a glob that matches the truth file or such a folder. Only the truth file is passed, not the input folder, because agents are told to search the input. Every transcript line carries `cwd`, so the reader keeps the working directory of each Bash call and read: a relative path resolves against it, through a leading `cd`, and is skipped only when none is recorded. A grep pattern is the first operand of grep, rg, ag, sed, awk and jq (unless `-e`, `-f` or `--regexp` supplied it), so `grep -c '/'` no longer reads `/`. A recursive search with no path in a folder above the key is flagged too. A run of the old and new matchers over every transcript under `~/.claude/projects` (read-only) found two real faults in the first version: a path with `[...]` made a RegExp throw, and a quoted sed script and a heredoc body were split into words read as commands. Both are fixed and tested; over 1,396 calls the new matcher flags nothing the old did not, except a glob that names the folder above the key.

**#1792: observe-tasks wording.** The question now excludes declarations as `def-format-cost` does. Nothing hashes or compares the old prompt: the prompt is only rebuilt from the task, so the change is a new run, not a re-score.

**#1793: the Explore path.** A score-level run of an Explore-typed task, answered in text, checks the answer is read, every agent is checked as Explore, and the referee is too. `combineItems` is tested directly, since no whole-run fixture reaches item mode.

**#1796: `--unsandboxed`.** Both the score record and the CLI flag are now tested, the flag through the real command.

**#1542: candidate order.** The candidate descriptions are sorted before joining. `results/2026-10-19-seeded-review.json` gets a `candidateOrderCaveat`: its rulings predate the sort, so a re-score needs the defect rulings re-refereed.
