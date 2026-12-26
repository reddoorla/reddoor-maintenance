# 2026-12-26: Issue cleanup, package 9: audits, content and launch checks

Landed in reddoorla/reddoor-maintenance as one combined PR (this one), made of #2469, #2470, #2471, #2472, #2473, #2475, #2476, #2477, #2478 and #2481, each reviewed on its own. `main` was moving about every 20 minutes and one CI run took as long, so ten separate landings kept losing the race: #2470 passed CI three times without merging. Brief: `briefs/2026-12-26-issue-cleanup/pkg-maint-audits.md` in reddoorla/reddoor-workspace.

Most of the 28 issues were small gaps left by earlier review rounds. What is worth keeping is where a check was wrong in a way its own tests could not show.

**The 1:1 contrast check (#2478) was redesigned, not patched.** The first version worked out in geometry which ancestor clips a spilling text: `overflow`, `contain`, `clip-path`, a positioned box escaping a static clip. Round 1 found legible text it failed. The walk is gone: the text is photographed in the viewport and the pixels say. Reviving the walk would mean reimplementing the browser's clipping.

**Turning a blend mode off moves things.** To tell covered text from invisible text, the check paints it black, then white. `mix-blend-mode: screen` on white turns both white, so the blend is switched off first. That also ended the box's stacking context, and the text dropped behind a positioned background, so invisible text passed. `isolation: isolate` keeps the stacking. A `filter` is replaced by `opacity(1)`, not `none`, because a filtered box is the containing block of a fixed child.

**The phone cut check (#2481) could crash a client's build.** Reading closed shadow roots needs Chromium's debugging protocol, and 150 nested `<div>`s overflow its encoder. It is best effort now: whatever the protocol refuses, the page is measured without. Old and new code were compared on 95 live pages of 23 sites: no page newly fails or newly passes.

**An inert carousel's peeking slide is a design; a cut line behind a dialog is a defect.** Both sit in an `inert` box. The first version looked only at the inert box's own edges and reported marquees. Any box between the text and the inert one now counts.

**When a night turns red (#2477), as the operator chose on 12-26.** A site an audit cannot measure reds the night once its stored result is 7 days old; one site never reds an audit by its share; sites with nothing new to write leave the total. Three beliefs corrected on contact:

- "7 days" cannot hold for the weekly a11y sweep, whose first miss already finds a week-old result. It gets 10.
- A stored date can be older than the launch: two launching sites hold dates from July's staging. The later of the two counts.
- A sweep of one audit files a site it could not measure as a failed write too, so the two-site floor did nothing there until round 2 ran the real function instead of a hand-built result.

**Defects of my own making.** One PR edited `docs/BACKLOG.md`, which is frozen here, and CI caught it. One pushed a type error. Two mutants were equivalent or did not compile, and were removed or reworded.

**Seen, not fixed.** `tests/db/migrate-processes.test.ts` failed once in CI: three of six processes reported the same migration as run. It is outside this package and went to the lead.

Usage: see ledger, session_013FT5PFbW8ALD6u2T3JKdGk
