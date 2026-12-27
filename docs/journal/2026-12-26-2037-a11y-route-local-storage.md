# 2026-12-26: an a11y route can be scanned with localStorage set

Asked for by the issue cleanup lead, for reddoorla/julia-johnson#58. The a11y audit is always a first-time visitor, so on a site that opens on an intro it scanned the intro at `/` and never the home page. A `reddoor.a11yRoutes` entry can now carry `localStorage` values, stored before the page loads.

**Why an empty page and not an init script.** An init script stays on for every later navigation and cannot be removed, so the next route would be scanned as a returning visitor too. localStorage can be written only from a document of the site's origin, so the audit serves itself an empty one there, writes, and after the route puts the storage back exactly as it was. The site never receives that request; a test reads its log.

**The name carries the values.** Findings are tagged by route name, and `/` is meant to be listed twice, so the second reads `/ (localStorage intro-seen=1)`.

**What the review caught.** When such a route did not load, putting the storage back failed as well, and that second error replaced the first: the operator was sent to a page the site does not have. A service worker answered for the empty page, out of `page.route`'s sight, so the site's 404 page ran and was charged to the route. And `Object.entries(localStorage)` leaves out a key named `key` or `length`. Whether any fleet site has a service worker is not known: an org code search said none, but it also missed sites known to use `a11yRoutes`, so its zero says nothing.

**A test that could not fail.** The first test for that hidden error passed with the fix taken out, four runs of four: the clash needs Chromium to be still on its way to `about:blank`, which the reviewer's setup hit and the test's did not. A mutant found it. The test now makes the restore always fail, and a second case checks that a failed restore after a good scan is still reported.

**An older test was right.** The first version visited `about:blank` once more with no time limit, and the test that every such visit is bounded went red. The visit was not needed, so it is gone.

Two small things from #2494's report are in the same PR: a report's deploy tick read `Ready` as not ready (#1926 fixed the other readers), and the comment in four fleet workflows still said one unmeasured site reds the night, which stopped being true with #1649.

Usage: see ledger, session_013FT5PFbW8ALD6u2T3JKdGk
