# 2026-12-26: classifier phrases match across a line break

Landed in reddoorla/reddoor-maintenance (this PR), closing #1914 and #1916. Part of the workspace brief `briefs/2026-12-26-issue-cleanup/pkg-maint-forms.md`.

Dashes were folded to spaces before phrase matching and whitespace was not, so a pasted template that wrapped scored 0. Both matchers now fold through one function. A dash inside a word folds to a space, as before.

**The replay changed nothing.** All 1,080 stored submissions were scored through `main` and the branch, read-only. 435 messages contain a line break or a wider gap, and no score or reason moved. Two made-up control rows, one per fix, did move (25 to 55, and 50 to 0), so the zero is a result and not a dead script. `main` reproduces the stored score on 846 of 989 scored rows; the rest were scored before later list changes.

**A line break is not always a wrap.** Review found the first version joining separate list items: "- a landing page" above "- one contact form" read as the seller phrase "page one", and with a link in the message a genuine enquiry reached 55 and was filed as spam with no email. The replay could not see it, because no stored message has that shape. A break now folds only when the next line begins with a lowercase letter. A pasted template that wraps just before a capital still goes unmatched, and a list typed in lowercase with no markers can still join. Round 2 found the same join over a dash used as punctuation ("our landing page - one that converts"), and round 3 over "page- one" and "page--one", which the round-2 fix had not covered. So dashes were cut back to what `main` does: one dash inside a word folds, and any other dash is a break. Only whitespace folds more than before, which is all #1914 asked for. Losing a spam match costs one junk email, and losing a lead costs the lead.

**#1915, the half with no choice in it.** Five pairs of signals reach the threshold with nothing naming them; each now has a test, and the note on the buyer phrases no longer says they can never carry a message toward it. No weight moved. Whether "free shipping" and "would you be open" belong on the weaker list is the operator's question and stays open.

Usage: see ledger, session_013FT5PFzJppNh2bguATroLU
