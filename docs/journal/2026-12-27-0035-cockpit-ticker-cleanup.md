# The cockpit ticker and layout: 32 issues, and three bugs the fixes made

Package 10 of the issue cleanup (P1-168): 29 issues fixed and three accepted by the operator with a
comment in the code (#2121, #2130, #2131), as one PR from `claude/cockpit-ticker`.

- **The ticker had one hover flag for every pointer.** A pen's leave cleared a resting mouse, and a touch
  could not clear itself. It now keeps one entry per pointer type (#2132). Most of the other ticker issues
  were the same flag seen from another side.
- **After a drag, Chromium reports a hover that is no longer true**: a `pointerover` at the old place, with
  no `pointermove`. The first idea was a timer. What works is to doubt that pointer's hover until it really
  moves (#2134). The browser test went from 5 of 10 runs allowed to 10 of 10 required.
- **Round 1's worst finding was ours.** To keep a drag's own `pointerleave` from clearing the entry, the
  code ignored every leave during a drag. A link dropped on the tab strip then left the row moving under
  the keyboard focus for good, which `main` never did. Believing the leave and letting `dragend` set the
  entry again needed less code and lost nothing: the mutant that removes the guard survived, which is how
  we found the guard had no job left.
- **Subgrid shared too much.** Sharing all four rows between two tiles lined the labels up (#2110) and put
  a context line up to 69px below its own label. Only the figure's row needs sharing.
- **A width in `rem` is not the room a table has.** The tables stacked at a 40rem screen, but the page's
  column stops at 1100px, so at a 40px default font a 2560px screen squeezed "Roalson Interests" into six
  pieces. Round 1 gave the name an 8rem floor, which pushed the table out of the column. Round 2 used a
  container query instead. Round 3 found that a section that is a container keeps its heading's margin
  inside, so three headings had moved down 20px. The container is now a box round each table.
- **A lock file that names its holder cannot be taken over safely.** Two runs can each clear a dead run's
  lock and each believe they hold it. Renaming it aside first was still wrong in 3 of 6 repeats. The build
  lock is now a SQLite transaction, which the system drops when its process ends (#2129).
- **A test that spun until a time broke under the weekly time-travel run**: the parent's clock is 90 days
  ahead and its children's is not, so each child would have spun for 90 days. They wait for a file now.
- **A house rule caught what four reviewers did not**: only the token sheet may define a custom property,
  and the tile's width was one. Only the full unit suite runs that check, so run it before the last round.
- **Measured with the shipped font (Pragmatica 700, tabular):** a digit is 0.65em and a comma at most
  0.384em, so nine digits are 6.62em. The CI font is narrower, so the fit is checked from these numbers.
- **`pnpm vitest` in a worktree whose `node_modules` is a link installs first** and rewrites the shared
  launchers to point at that worktree. Use `node node_modules/vitest/vitest.mjs` there.

Review: rounds 1 to 3 dirty, round 4 minors only. The worst finding of rounds 1, 2 and 3 was each made by
the change under review, not found on `main`.

Usage (to the PR, most of the session): $33.45, 5,880/369,019 tokens, 48,172,042/2,786,847 cache, rate limit allowed_warning
