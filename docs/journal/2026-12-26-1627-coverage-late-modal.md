# 2026-12-26: the Turnstile coverage pass judges a modal that opens late

Landed in reddoorla/reddoor-maintenance (this PR), closing #1943 and #1903. Part of the workspace brief `briefs/2026-12-26-issue-cleanup/pkg-maint-forms.md`.

The pass exists to find a lead form with no Turnstile widget, because on a gated site everything sent from it is stored as spam and emailed to nobody. It waited for a clicked modal with a string predicate. Playwright re-`eval`s a string on every poll, the starter's CSP refuses that, so a modal that opened even 300 ms after the click was never judged and the page read as a pass.

**Polled from Node instead of a function predicate.** The check is a string built from shared pieces. `page.evaluate` of a string is allowed under that CSP, so a 50 ms loop around it needs no second copy of the judge. It also stops as soon as the click leaves the page, where the old wait ran out its 5 s.

**Closed native dialogs move from the page's verdict to the click's.** A component can mount its widget only once the dialog is open, so judging the closed one was a false critical alarm. The cost of skipping it would have been silence about a form nothing on the page opens, so those are named "modal not judged" in the summary.

**One trigger per key, each on a fresh load.** The first trigger may name a modal the page does not have. A reload costs a second or two, and it is the only state in which the next click means anything: an open modal usually swallows it. No further trigger starts more than 18 s into a page, because a page that overruns its 45 s cap loses the verdict it already earned.

Whether any live site's modal opens late was not measured here. The next nightly run will say.

**No widget at first sight is not a verdict.** The first version judged the dialog the moment it appeared. Review opened a modal that mounted its widget 150 ms later and got a false critical, a new one under the CSP. A dialog with no widget is now watched to the end of the 5 s, and only a covered one ends the wait early.

Usage: see ledger, session_013FT5PFzJppNh2bguATroLU
