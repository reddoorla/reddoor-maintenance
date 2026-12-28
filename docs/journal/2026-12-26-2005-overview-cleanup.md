# 2026-12-26 — Sixty-two overview follow-ups, and what only a browser could see

Lands in the PR that closes the issue cleanup's `maint-cockpit-overview` package, all but reddoorla/reddoor-maintenance#2087. Four branches (wording, trends, first screen, the nightly bar) were built and reviewed apart, then merged into one, because `main` was moving faster than a CI run.

**The defects that got past the tests were rendered ones.**

- **#2094 was "fixed" with every test green and nothing changed.** The label and its hidden words sat in one inline wrapper, and the tests compared `textContent`, which had been right all along. `.visually-hidden` is `position: absolute`, so it is a block, and a block puts a space in the accessible name: Playwright's `ariaSnapshot()` still read "Backup : finished". Each step is now one hidden phrase, its visible label is `aria-hidden`, and the pin is the snapshot.
- **#1844's "Not checked lately" printed at 1.6rem bold and broke as "Not / checke / d lately" at 1280.** The first-screen branch already gave unmeasured scores a small style; the merge carries `measured: false` to it.
- **#2205's rehearsal note named the wrong night.** It dated the event with `expectedNight`, which answers "which night should be written by now" and steps back an extra night before 6am. Real rehearsals finish near 06:11Z, 10:11pm Pacific, so every one read a night early. Its test used 12:00Z and pinned the wrong answer. It now uses `nightOf`, the rule that writes the night.
- **#2062's round dot stopped growing in.** A non-scaling stroke ignores `transform: scale()`, so the animation now grows its `stroke-width`.
- **#2088's stripes were notched at each tile edge.** The tile drew its diagonal and not the two neighbouring corners.

**Two branches, each right, were wrong together.** One says a bounced report bounced (#1852); the other lets an override's event speak for its report (#2075). A bounced override therefore read "Report sent with an override". It now reads "…, then bounced", from either source.

**The browser suite's own seed had gone out of date.** #1867 gives a line an end dot only where it reaches the newest night. The seed's newest night carried no levels, so the 390px contrast check found no dot. The rule is right; the seed now has levels on that night.

**Settled here.** Lately no longer hyphenates (#2074): it split "re-hearsal", and long names wrap without it. A negative count reads "malformed reading", not the "not in this row" #2106 asked for, because `main` already rules it so.

**Not done.** #2087, the bar's start time, waits on the conductor recording when it starts. A chart selection still survives a change of only the first night (#2209), which the #2174 test requires. `/`'s ticker still prints a speed score from an audit the medians call "not checked lately". The 21 stale mutant entries on `main` (`how`, `live-columns`, `identity` and others) are untouched.

**A merge slip.** Merging `main` into the wording branch, the conflict list was cut short with `tail -3`, and markers in three files were committed and pushed. The next review caught it. `git diff --name-only --diff-filter=U` before `git add` is the check.

Usage: see ledger, session_013FT5PEzf8QL2KV4NBWmiDb
