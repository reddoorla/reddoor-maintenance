# 2026-12-24 — The morning report's lists, and a stale GitHub sweep that says so

Landed as the PR that carries this file (R5, R40 and R8 of the Reddoor-wide review). The matching home-base edits (`pm-pass.md`, `pm-lists.md`, `closing-lines/`, seven decision files) are in reddoorla/reddoor-workspace.

**"Decision files unreadable" was a format alarm that hid the list it guards.** It was in every morning report from 12-09 to 12-24, because `decisions.mjs check` failed on two files at first and seven by 12-17. All seven were answered: two had an `asked` four minutes off their file name, two had no front matter, two had `refs` in another YAML shape, one had a stray empty `## Answer` above the real one. None could hide an open ask, yet together they replaced the open-asks line. A format slip in a settled file now prints `WARN` and exits 0. "Settled" means one status, and either withdrawn or answered with a real answer. Four of the seven files became warnings. The other three were still errors, correctly, and were repaired by hand, so the code change alone would not have cleared the line.

**The stale sweep made the digest look better.** `collectRenovateIssues` and `collectCiIssues` skip a row whose GitHub sweep is over three days old, so three days after the sweep stops both alerts vanish. The new `github-signals-stale` item is the `url-probe-stale` pattern again. It does not name one repo whose probe has never worked while others are fresh; that is the older item's trade-off too.

**`scripts/pm-lists.mts` prints what no nightly holds**: open Prismic releases, offers out, asks waiting on a client, launching sites with no next date, closing lines to post. The process cannot reach the Prismic connector, so the pass reads the releases and hands them over as JSON. Prismic keeps a published release in the list as an empty, editable shell, so "empty" and "published" are printed as separate facts.

**The first review round found that the script's one promise was false.** Its header says an unread list is never printed as empty. Five inputs did exactly that: every repository failing to read, a table row with no leading pipe, a closing-lines file with `* ` bullets, a billing-hold client's asks, and a second status line spelt `Status :`. The tests had covered only the case with no releases file at all. The real `pm-lists.md`, written after the tests, also failed on its first run, because "Asked" did not take `not recorded`.

**Round 2's one code finding was made by a round-1 fix.** To stop a billing-hold client vanishing without a word, round 1 listed their asks, and a due one would then have reached the top of stack, against the operator's 12-22 answer. The cut was simpler than either version: a held client is named on one line, and their asks are never listed.

**Round 3's was made by round 2's.** The closing-lines reader had learned to join wrapped lines and skip headings, and `#web · …` counted as a heading, so the line vanished. The joining is cut: one ask is one line, and everything but a blank or a real heading is printed, as read or as not read. A wrapped line now shows as two pieces instead of being guessed at.

**Known gap.** One unreadable row in `pm-lists.md` stops the whole script, by name and with exit 1. The pass keeps that file and can fix the row, so it was left.
