# 2026-12-24: Google Indexed asks Google whether the page is indexed

Landed in reddoorla/reddoor-maintenance (this PR), roadmap row R18 of the workspace's Reddoor-wide review and part 2 of the operator's answer Q1 (`decisions/2026-12-23-1643-reddoor-wide-review-answers.md` there): "switch the check to Search Console's URL Inspection … A fail or unknown goes to him as a blocker, not to the client as a tick."

The old check read the brand search's rank and called page 1 "indexed". On today's fleet that called indexed pages missing: Vineyard ranks 18th for its own name and Williamson Construction 14th, and both home pages are in the index.

**The verdict.** `PASS` is a pass. `NEUTRAL` and `FAIL` are a fail, with Google's own words in the note. Everything else is unknown: no verdict, a verdict this code does not know, an API error, no property, no credentials. The rank stays in the note and in the email's "Page 1 Google Result (#n)" label, and decides nothing.

**It blocks a Maintenance send now.** Google Indexed was the one advisory item, so a fail stopped nothing. Every listed item gates, and the "advisory — never blocks" label on the site page went with it. A site the operator took off Search Console (`no search console`) reads `n/a`, and a refresh clears a draft that was already blocked. The send-anyway override still works.

**Measured read-only on 2026-12-24, asking as the reports account.** Fourteen maintained sites pass. Unknown, so their next Maintenance draft will be blocked until someone acts: 1836dig, Roalson and Vida (Google refuses the reports account; the operator's own account can read all three), Beachfront (the same refusal, and its property is the wrong host), 29 Navy (no property matches), and LA Homelessness Youth (nothing recorded to ask about).

**A belief corrected.** The brief listed LA Homelessness Initiative and both Williamsons as unreadable. They are readable now.

**A URL-prefix property answers only for addresses under it.** Beachfront's row is the apex and its property is `www`, so even with access the reports account could not ask about its home page; the check would say so (unknown). It needs an apex or Domain property. The first version asked about the property's own root instead. Review round 1 showed that wrong both ways: Beachfront's `www` redirects, which read as "not in the index", and a property for `/blog/` would have passed the home page on the blog's answer. Only the home page is ever asked about now.

**Review round 2** was clean on all three lenses. What it left is filed as an issue, linked from the PR.

**Kept as it was:** a refresh that comes back unknown does not replace a pass or a fail already on the draft (#929).

Usage: recorded in the workspace journal entry for this session.
