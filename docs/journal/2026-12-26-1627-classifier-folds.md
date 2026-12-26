# 2026-12-26: classifier phrases match across a line break

Landed in reddoorla/reddoor-maintenance (this PR), closing #1914 and #1916. Part of the workspace brief `briefs/2026-12-26-issue-cleanup/pkg-maint-forms.md`.

Dashes were folded to spaces before phrase matching and whitespace was not, so a pasted template that wrapped scored 0. Both matchers now fold through one function, and a run of dashes and spaces becomes one space, so "link - building" matches too.

**The replay changed nothing.** All 1,080 stored submissions were scored through `main` and the branch, read-only. 435 messages contain a line break or a wider gap, and no score or reason moved. Two made-up control rows, one per fix, did move (25 to 55, and 50 to 0), so the zero is a result and not a dead script. `main` reproduces the stored score on 846 of 989 scored rows; the rest were scored before later list changes.

Usage: see ledger, session_013FT5PFzJppNh2bguATroLU
