# 2026-12-26: land-prs minors: required checks, bring-main, test-change gate

Three commits on `claude/ic-land-prs`, not pushed: required checks keep their app and skipped runs, the dry-run names required checks (#2043, #2044, #2045); a bring-main is the commits staging lacks minus main's own (#2360); the test-change gate reads each changed test file's line states from the parser (#1936, #2004, #1822).

**Why the gate reads states.** The gate guessed each hunk's start state (code, or comment when the first line starts with `*`). The guess flagged a Markdown bullet in a template literal and a glob in a template, and it missed a closer moved down past text (#2004). Now the head text is read once, the old text is rebuilt from it and the patch (`rebuildBefore`, which checks every context and added line), and both are parsed with the TypeScript parser (`lineStatesOf`). A parse diagnostic, a failed read or a failed rebuild falls back to the guess, as before. The fallback is unchanged, so #2004's widening stays out of it.

**Measured.** Old and new `testChangeFlags` over the last 60 commits touching `tests/`: 869 changed files, 647 code files read exactly, 647 of 647 rebuilt text equal to git's. No old reason disappeared. The new gate adds two reasons, both in `f78891355` (`tests/forms/form-e2e-marker-filters.test.ts`): `digestLeads: 1,` and `digestLeads: 0,` are changed values inside an `expect(` call, past its first line, with no re-added copy. The guess had not seen them, because their matcher line was outside the patch's context.

**Bring-main.** The merge-base check missed a criss-cross history, where GitHub names one of several bases. The set difference does not depend on which base GitHub names. Both comparisons are read to the end, 250 a page.

**Mutations, all red.** App match dropped, skipped counts always, classic read left after the dry-run return, set difference reversed, second page dropped, exact states ignored, parse errors ignored, rebuild mismatch ignored, moved config credited again, the round cap at `>` and the cap only when the head moved, CLOSED read as MERGED, and the pending-check re-view dropped. Each was restored from a copy and checked with `cmp`.

**Test changes.** `requiredChecksFrom`, `classicRequiredChecksFrom` and `unmetRequiredChecks` now take and return `{ context, appId }` (the test expectations were updated to match). The dry-run test's allowed-call list now includes the classic read. The bring-main fixtures use `compare` listings with `total_commits`, not `merge_base_commit`; the "no merge base" stop case is now "named no commit count".

**Review round 1, on the same branch.** Three commits on top: the gate keeps every reason main gives (`e86951ef`), mutant M9 names the guess (`0519617f`), the checks wait and the bring-main read (`34504201`). Findings and their fixes:

- _An assertion parked in an inline snapshot counted as re-added._ A snapshot's lines were exempt from being text, whatever they held. Now a snapshot line is text when it holds an assertion, a skip or an `.only`, and a skip in snapshot text backs no added skip.
- _A changed value was missed unless the call began with a bare `expect(` or `assert(`._ The guessed value (`valueLines`, which knows every matcher) now stays beside the parser's, so no receiver loses the reason.
- _A lone CR or U+2028 before a value shifted the line map._ TypeScript breaks lines at those; the arrays break at LF only. The map is now built from the arrays' own breaks.
- _JSX text read as a comment._ `<p>{x}/*.ts</p>` opens a comment in the scan, and the parser's states would be as wrong as the guess. A file whose parse holds a JSX node gets no states and reads as on main. The fallback is main's gate, so there is no new behaviour to explain.
- _A file too deep for the walk threw._ 20,000 joined strings and a 5,000-call chain overflowed the stack. The parse and walk are caught and the file reads as on main.

Measured on the gate with the reviewer's harness: 96 synthetic cases and 15 move cases lose no reason except two settled ones (an assertion moved into `${() => {...}}`, which the parser calls code, and test code inside a template fixture). Over the last 60 commits touching `tests/`: 274 changed files, none loses a reason, 2 gain one. Over 400 commits (skipping the newest 100): 1,633 files, none loses a reason, 46 gain one. The gains are the parser's value rule on lines of a multi-line assertion call past its first line, which main did not flag. They are stricter, not weaker. Fallback differences from main: 0.

Mutants: the 17 round-1 mutants are in `tests/scripts/land-prs.mutations.json`; 16 go red. The one that survives (an added file's states) is equivalent: no flag depends on an added file's states, since it has no removed or context line. Seven sidecar entries had gone stale when the branch's earlier commits changed the code they point at; they now point at the current lines. All 81 entries are red or expected.

Usage: see ledger, session_013FT5PBnhxfAawUbij3fMTC
