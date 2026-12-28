# 39 follow-ups on the cockpit's pages (2026-12-26)

Landed with the PR that adds this file. Package 4 of the issue cleanup: approvals, the backlog
parser, the Sites, site, triage, inbox and sign-in pages, the attention ladder, and what the
nightlies hand them. Seven branches, built and reviewed apart, then merged into one so `main`
takes one CI run.

**The reviews earned their cost on the fixes, not the features.** At least four of the seven
branches came back dirty from round 1, and the worst findings were ways a fix was wrong:

- `pm-cockpit --since` was changed so an item no longer reads NEW on two mornings. It then read
  NEW on **no** morning whenever the digest ran after the morning pass, as it did on 2026-12-16
  (pass 12:58Z, digest 15:00Z). A day cannot settle that, so the digest's snapshot now keeps the
  instant it first flagged a key. Keys flagged earlier have only a day and may show twice, once.
- The same change printed escalations in Pacific time. For a direct vuln or a Renovate PR, both
  ends are UTC days, so converting one end made every rise look a day short of its rule. Those
  print in UTC again; a dead letter's and a transitive vuln's are real instants and print in
  Pacific. The output says which is which.
- An accessibility run that scanned 0 of 0 routes stopped counting as clean on the alarm, the
  Sites row and the site page, and still counted as a pass on the overview's health bar.
- A warning meant for one line a night printed once per site, about 18, where GitHub shows about
  10, and it landed inside `audit --json`.

**Tests that agreed with a wrong picture.** Grouping a card's items by site id (#2409) quietly
moved some reasons to the end of their card. Nothing failed for that reason on its branch: the
snapshot file that shows it had not been run there. It was found when an unrelated change made
someone run it, and its diff held two things, one expected and one not. Reading the diff before
`-u` is what separated them.

**Beliefs corrected.**

- "Two sidecars no longer apply" (#2215) was 42 entries in 12 files by the time it was measured.
  `mutate --check` over every sidecar takes a few minutes and nothing runs it.
- An in-memory libsql database does not survive a transaction: the next query opens a new, empty
  one, and the error is "no such table". A test that stores in a transaction needs a file.
- The 6am rule (#2066) needs 33 nights read, not 32: the night held back until 6am comes out of
  the 30-day window otherwise.

**Kept as they are.** The digest does not mark a Renovate rise WORSE; its badge means "since the
last mail". The held-package carry (#1953) has no time limit. An item that appears between the
digest and the morning pass can still read NEW twice.
