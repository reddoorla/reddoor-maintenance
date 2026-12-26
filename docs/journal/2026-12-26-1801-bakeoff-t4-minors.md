# 2026-12-26: the t4 and explore scorers' review minors (#1783, #1784, #1786, #1787, #1791, #1792, #1793, #1796, #1542)

Landed in reddoorla/reddoor-maintenance (this branch), closing the nine minors and nits from review rounds 1 of #1780, #1785, #1790 and #1795 (P1-55).

**Why these were open.** Each named a path the suite did not pin, or a scorer behaviour a real run would hit before CI did. Each fix comes with a test that goes red under the named mutation, run by hand and restored.

**#1783: pnpm reads a workspace file above an eval tree.** The probe was pnpm 11.11.0, the version the pin uses. A tree with no `pnpm-workspace.yaml` of its own reads the `pnpm-workspace.yaml` of an ancestor, and the `.npmrc` beside that ancestor (script-shell and store-dir both took effect). A tree with its own workspace file reads nothing above it: an ancestor `.npmrc` and an ancestor workspace file both had no effect. A bare `.npmrc` above with no workspace root above it was not read either. `refuseAncestorConfig` refuses an install whose parent chain holds either file, except the caller's `$HOME/.npmrc`, and names the file. It runs in `planTree` before the install. Not checked: pnpm 10.28.0, which the issue also reproduced on.

**#1784: the store-dir plumbing.** `install(cwd, store)` is tested through an empty install that creates the store. A `t4.json` with no store now fails with an error that says the run predates stores. The `planTree` calls are not tested directly: that needs the pin's commit in a clone.

**#1786: observe's cache key.** A seeded `evaluated.json` is served only under the key the run computes, so a wrong key or a dropped transcript evaluates again and fails for want of a `t4.json`.

**#1787: reference disputes.** The dispute is deduplicated by disagreement id, so two referee notes on one held-out test both show. A score-level test checks the result file carries them.

**#1791: a search of a folder above the answer key.** `secretReads` now flags a Read, Grep or Glob path, or a searching command's argument, that is an ancestor of the truth file. Only the truth file is passed, not the input folder, because agents are told to search the input. Relative paths are skipped: no transcript records the agent's working directory.

**#1792: observe-tasks wording.** The question now excludes declarations as `def-format-cost` does. Nothing hashes or compares the old prompt: the prompt is only rebuilt from the task, so the change is a new run, not a re-score.

**#1793: the Explore path.** A score-level run of an Explore-typed task, answered in text, checks the answer is read, every agent is checked as Explore, and the referee is too. `combineItems` is tested directly, since no whole-run fixture reaches item mode.

**#1796: `--unsandboxed`.** Both the score record and the CLI flag are now tested, the flag through the real command.

**#1542: candidate order.** The candidate descriptions are sorted before joining. `results/2026-10-19-seeded-review.json` gets a `candidateOrderCaveat`: its rulings predate the sort, so a re-score needs the defect rulings re-refereed.
