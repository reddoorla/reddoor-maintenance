# 2026-12-28: the nightly bar's countdown failed builds for most of an hour a night

Landed in reddoorla/reddoor-maintenance (this PR), for #2525, part of the issue cleanup.

**What broke.** The bar says how long until the next run. From 9:07pm to 10:07pm PT that is "in 59 minutes" down to "in 1 minute", and the two-digit form is the longest it ever has. The line could not wrap, so at 320px wide with a 40px default font it ran 3px past the page. Four layout tests in `tests/cockpit/snapshot-navigation.test.ts` measure exactly that, so builds whose cockpit tests ran in that hour were red, until the last ten minutes or so, when one digit is short enough. Package 7 found it on #2524; it reproduced here at 9:26pm PT on the real clock, the same four tests.

**What hid it.** The tests read the real clock. For 23 hours a day the words were short enough.

**The 3px was the small half.** The time's column took all the room it wanted, so "Next run" beside it was one letter per line at 320px with a 32px or 40px default font, and at 390px with 40px, at every hour. The words themselves stay 16px; what grows is the spacing around them, which is in rem. No test looked. Letting the line wrap, the fix first proposed, would have stopped the scroll and kept that: a grid gives an `auto` column its full width before a `minmax(0, 1fr)` one gets anything. So below 17rem the bar is 1.5rem instead of 3rem and the time goes under the name. That also ended "Bac/kup" and "Sec/urity" at 320px with a 40px default. At 1280, 900, 390 and 320 with a 16px default the bar is the same pixel for pixel.

**The clock in the test.** Pinning the browser's clock would do nothing: the page corrects its clock to the server's. The app's server runs inside the test process, so faking `Date` there moves both. The first version called `vi.setSystemTime` alone, and review caught it: its `vi.useRealTimers()` drops the weekly time-travel run back to today, the gap `vitest.time-travel-setup.ts` names, and every later test in the file that reads the clock would have looked for the wrong night. `vi.useFakeTimers({ toFake: ["Date"] })` puts the shifted clock back. Review also found the test measured to the section's padding, so a countdown that could not wrap would have passed. The new test runs at 05:07:30 UTC whatever the hour.

**Left as it is.** At 320px with a 48px default font the page still scrolls 4px sideways. It is not the bar: every word of the bar is inside its section there, and the test checks that.

Usage: see ledger, session_013FT5PEVG3tEd99mxwnpTHQ
