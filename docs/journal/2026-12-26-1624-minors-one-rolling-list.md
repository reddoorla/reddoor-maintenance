# 2026-12-26: review minors go on one rolling list per area

Landed in reddoorla/reddoor-maintenance (this PR). It is item 5 of the workspace brief `briefs/2026-12-26-issue-cleanup/worker-brief.md`, and it changes rules only.

The operator asked to start 2027 with no open issues. On 12-26 this repo had 370, of which 332 read as review follow-ups or minors, and about one was closed for every ten filed. The source was our own rule: since 10-12 a minors-only round has been clean on the condition that each minor is filed as an issue. That stopped the endless review rounds, and it moved the cost to the issue list. Clearing the list without changing the rule would fill it again.

His answer (`decisions/2026-12-26-1554-issue-cleanup-scope.md`, 7:53am PT) was one rolling issue per area. `CLAUDE.md` now says so in a rule of its own and `AUTONOMY.md`'s review step matches. The seven areas come from the packages the 12-26 inventory sorted this repo's open issues into, not from the folder layout.

**What the brief did not say, and this adds:** when a list ends. A rolling issue that never closes would keep every repo above zero for good, so a list with no open line is closed and the next minor opens a new one.

**What the review added** (one round, no real defect, six minors, all folded in): a PR says `Refs`, not `Closes`, or merging one fix would close the list over the rest; the line goes in the body, read again just before writing, because several sessions edit the same list; and anything outside the seven areas goes in `scripts`, so the number of lists cannot grow.

**Left as it was:** a finding that needs content no live page has is still filed as its own issue. His answer covers minors, and that case is labelled `decision`, not `minor`.

Nothing enforces this. A session that files a minor as its own issue will not be stopped, so the count of new follow-up issues is the check.

Added the same morning, on a second answer of the operator's: every open issue sits in a backlog item with a priority. `CLAUDE.md` carries the short form and points at the workspace for the rest, so the two cannot drift far.
