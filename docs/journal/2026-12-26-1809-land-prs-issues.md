# 2026-12-26: land-prs minors: required checks, bring-main, test-change gate

Three commits on `claude/ic-land-prs`, not pushed: required checks keep their app and skipped runs, the dry-run names required checks (#2043, #2044, #2045); a bring-main is the commits staging lacks minus main's own (#2360); the test-change gate reads each changed test file's line states from the parser (#1936, #2004, #1822).

**Why the gate reads states.** The gate guessed each hunk's start state (code, or comment when the first line starts with `*`). The guess flagged a Markdown bullet in a template literal and a glob in a template, and it missed a closer moved down past text (#2004). Now the head text is read once, the old text is rebuilt from it and the patch (`rebuildBefore`, which checks every context and added line), and both are parsed with the TypeScript parser (`lineStatesOf`). A parse diagnostic, a failed read or a failed rebuild falls back to the guess, as before. The fallback is unchanged, so #2004's widening stays out of it.

**Measured.** Old and new `testChangeFlags` over the last 60 commits touching `tests/`: 869 changed files, 647 code files read exactly, 647 of 647 rebuilt text equal to git's. No old reason disappeared. The new gate adds two reasons, both in `f78891355` (`tests/forms/form-e2e-marker-filters.test.ts`): `digestLeads: 1,` and `digestLeads: 0,` are changed values inside an `expect(` call, past its first line, with no re-added copy. The guess had not seen them, because their matcher line was outside the patch's context.

**Bring-main.** The merge-base check missed a criss-cross history, where GitHub names one of several bases. The set difference does not depend on which base GitHub names. Both comparisons are read to the end, 250 a page.

**Mutations, all red.** App match dropped, skipped counts always, classic read left after the dry-run return, set difference reversed, second page dropped, exact states ignored, parse errors ignored, rebuild mismatch ignored, moved config credited again, the round cap at `>` and the cap only when the head moved, CLOSED read as MERGED, and the pending-check re-view dropped. Each was restored from a copy and checked with `cmp`.

**Test changes.** `requiredChecksFrom`, `classicRequiredChecksFrom` and `unmetRequiredChecks` now take and return `{ context, appId }` (the test expectations were updated to match). The dry-run test's allowed-call list now includes the classic read. The bring-main fixtures use `compare` listings with `total_commits`, not `merge_base_commit`; the "no merge base" stop case is now "named no commit count".

**Review round 1, on the same branch.** Three commits on top: the gate keeps every reason main gives (`e86951ef`), mutant M9 names the guess (`0519617f`), the checks wait and the bring-main read (`34504201`). Findings and their fixes:

- _An assertion parked in an inline snapshot counted as re-added._ A snapshot's lines were exempt from being text, whatever they held. Round 2 replaced that rule (below): every line of an inline snapshot is text, and a skip in snapshot text backs no added skip.
- _A changed value was missed unless the call began with a bare `expect(` or `assert(`._ The guessed value (`valueLines`, which knows every matcher) now stays beside the parser's, so no receiver loses the reason.
- _A lone CR or U+2028 before a value shifted the line map._ TypeScript breaks lines at those; the arrays break at LF only. The map is now built from the arrays' own breaks.
- _JSX text read as a comment._ `<p>{x}/*.ts</p>` opens a comment in the scan, and the parser's states would be as wrong as the guess. A file whose parse holds a JSX node gets no states and reads as on main. The fallback is main's gate, so there is no new behaviour to explain.
- _A file too deep for the walk threw._ 20,000 joined strings and a 5,000-call chain overflowed the stack. The parse and walk are caught and the file reads as on main.

Measured before round 2 (not re-measured after it): on the gate with the reviewer's harness, 96 synthetic cases and 15 move cases lose no reason except two settled ones (an assertion moved into `${() => {...}}`, which the parser calls code, and test code inside a template fixture). Over the last 60 commits touching `tests/`: 274 changed files, none loses a reason, 2 gain one. The earlier figure of 46 gains over 400 commits (skipping the newest 100) is withdrawn: it came from a different window and is not the count. An independent replay over the newest 400 first-parent commits counted 124 reasons gained, in 22 files, and none lost, and 0 of 900 commits flagged for a bare closer alone. The gains are the parser's value rule on lines of a multi-line assertion call past its first line, which main did not flag. They are stricter, not weaker. Fallback differences from main: 0.

**Review round 2, on the same branch (`18357140`).** Three findings, each with a test written red first:

- _A plain value line parked in an inline snapshot re-added a removed value._ `exactlyWholly` no longer reads a snapshot's content. Added snapshot lines are counted apart (`snapLeft`) and take only a removed snapshot line, so a plain `"a",` removed from an assertion is flagged.
- _A value was missed when its opener was more than three lines above the change, unless the callee was a bare `expect(` or `assert(`._ The rule now reads a matcher on any receiver from the callee's name (`OPENS_VALUE`), and an `assert` call in any chain (`ASSERTION_CALLEE`). `ctx.expect(x).toEqual({`, `(expect(x)).toEqual({`, `t.assert.deepEqual(x, {` and `assert.deepEqual<Foo>(x, {` are all covered; a far `build({` stays unflagged.
- _Pins._ The closing line of a multi-line `expect(` is a value, and a file whose only JSX is `<A/>` or `<></>` reads as on main. Each has a test; the mutants that drop them go red.

Review round 3: the callee rule made a matcher's template argument a value, while its added copy, being template text, re-added nothing, so ``ctx.expect(f).toBe(` `` with its text, moved unchanged with its test, was flagged. An added template value now re-adds a removed template value whatever matcher holds it. No commit of the last 400 had the case.

Mutants: the sidecar `tests/scripts/land-prs.mutations.json` has 88 entries. Round 2 replaced R1-A13, whose find named the deleted `holdsCall`, and added R2-A17 to R2-A22 (the snapshot count, the matcher and assert-chain parts, the closing line, and the two JSX forms). At round 2, run in full: 85 red as expected; R1-A17 (an added file's states) survives, as its entry says, and is equivalent. R1-A16 (the guess dropped in exact mode) survived round 2; round 3 found what only the guess reads, a check in the body of an assertion helper (`function assertShape(x) {`), and that test turns it red. Seven sidecar entries had gone stale in round 1; they point at current lines.

Usage: see ledger, session_013FT5PBnhxfAawUbij3fMTC
