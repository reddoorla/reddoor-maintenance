# 2026-12-26: land-prs minors: required checks, bring-main, test-change gate

Three commits on `claude/ic-land-prs`, not pushed: required checks keep their app and skipped runs, the dry-run names required checks (#2043, #2044, #2045); a bring-main is the commits staging lacks minus main's own (#2360); the test-change gate reads each changed test file's line states from the parser (#1936, #2004, #1822).

**Why the gate reads states.** The gate guessed each hunk's start state (code, or comment when the first line starts with `*`). The guess flagged a Markdown bullet in a template literal and a glob in a template, and it missed a closer moved down past text (#2004). Now the head text is read once, the old text is rebuilt from it and the patch (`rebuildBefore`, which checks every context and added line), and both are parsed with the TypeScript parser (`lineStatesOf`). A parse diagnostic, a failed read or a failed rebuild falls back to the guess, as before. The fallback is unchanged, so #2004's widening stays out of it.

**Measured.** Old and new `testChangeFlags` over the last 60 commits touching `tests/`: 869 changed files, 647 code files read exactly, 647 of 647 rebuilt text equal to git's. No old reason disappeared. The new gate adds two reasons, both in `f78891355` (`tests/forms/form-e2e-marker-filters.test.ts`): `digestLeads: 1,` and `digestLeads: 0,` are changed values inside an `expect(` call, past its first line, with no re-added copy. The guess had not seen them, because their matcher line was outside the patch's context.

**Bring-main.** The merge-base check missed a criss-cross history, where GitHub names one of several bases. The set difference does not depend on which base GitHub names. Both comparisons are read to the end, 250 a page.

**Mutations, all red.** App match dropped, skipped counts always, classic read left after the dry-run return, set difference reversed, second page dropped, exact states ignored, parse errors ignored, rebuild mismatch ignored, moved config credited again, the round cap at `>` and the cap only when the head moved, CLOSED read as MERGED, and the pending-check re-view dropped. Each was restored from a copy and checked with `cmp`.

**Test changes.** `requiredChecksFrom`, `classicRequiredChecksFrom` and `unmetRequiredChecks` now take and return `{ context, appId }` (the test expectations were updated to match). The dry-run test's allowed-call list now includes the classic read. The bring-main fixtures use `compare` listings with `total_commits`, not `merge_base_commit`; the "no merge base" stop case is now "named no commit count".

Usage: see ledger, session_013FT5PBnhxfAawUbij3fMTC
