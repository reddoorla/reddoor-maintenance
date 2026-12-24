# 2026-12-24: our audits stop counting as visitors

Landed in reddoorla/reddoor-maintenance (this PR, #2432). Row R21 of the Reddoor-wide review, part one.

A headless page load is a visitor to GA4. From 11-22 to 12-21, 41,627 of the fleet's 54,753 sessions carried the host `localhost`, and our nightlies were 17% of the engaged sessions January's reports count. Every browser this package opens now goes through `launchBrowser` (`src/util/analytics-block.ts`), which answers requests to Google's analytics hosts on the spot. Lighthouse opens its own Chrome, so it takes the same list as `blockedUrlPatterns`.

**Answered, not aborted.** An aborted request logs "Failed to load resource", and the fleet's smoke specs fail a page on any console error. Aborting would have turned every tagged site red the night this shipped.

**Beliefs corrected on contact.**

- "Block the googletagmanager and google-analytics hosts" is not enough. A live gtag.js posts each hit to `www.google.com/g/collect` as well (measured on reddoorla.com). That host also serves reCAPTCHA and Maps, so only the path is refused.
- Playwright's `context.route` does not see a request sent from `pagehide`, in any of the three engines, and gtag.js sends one there. It only matters where the tag's script is allowed to run (the `ga-tag` check and the prospect crawl, whose question is which tag a page loads), so those two also drop hits inside the page: by beacon and by keepalive fetch.
- `unrouteAll` in the prospect form probe would have removed the block for the rest of a crawl. It now removes only its own route.
- Patching Playwright's `launch` for the shared config reached further than the sites' specs. `reddoor-maint audit` loads that module too, through the a11y audit, so there the `ga-tag` check ran under a second, stricter block that answered the tag's loader itself. A dead tag read as firing. My tests imported the check alone and passed; review found it. A browser is now guarded once and the last caller's options win, and a test loads the audits first, as the CLI does.
- My answer to a refused request carried `access-control-allow-origin: *`, which fails a credentialed fetch and logs the console error the answer exists to avoid. Without it Playwright answers for the page's own origin. Review found this one as well.

**How the test counts.** One local server is both the site and the browser's proxy, so whatever would have reached Google arrives there and is counted, and nothing leaves the machine. An unblocked browser is the control: it reaches every host on the list. The axe test's first version passed with the block removed, because that fixture's CSP stopped the tag first. It now serves no CSP and carries its own unblocked control.

**Measured live** through a proxy that refuses Google: Lighthouse on revogen.com asked for `www.googletagmanager.com` before and for nothing after, and best practices read 0.96 before and 1 after, because the blocked tag no longer logs an error behind that proxy. Performance may rise slightly on tagged sites, since Google's script no longer loads in the audit.

**CodeQL** read the host list as an unescaped pattern (it was escaped a line later). The hosts are now written once as an escaped pattern and the plain list is read from it; the resulting expression is unchanged.

**Tried and cut.** Review showed an image hit escaping on `pagehide`, so I dropped those in the page too. Each of the next two rounds then found a defect in that code: a `data:` GIF that logged a CSP error, then a crash on pages that replace the global `Event` (MooTools does). For a GA4 hit, the live gtag.js reaches for an image only when `sendBeacon` returns false, and ours always returns true, so the code guarded a case the tag cannot produce. It is gone. The real gtag.js (552 KB, fetched 12-24), served locally on a test page, sent hits to `www.google-analytics.com` and `www.google.com` while open and to the first again on leaving; under `allowLoader` it sent none at either point.

**What this does not reach yet.** The central smoke run executes a site's own specs with the site's installed copy of this package, so those `localhost` hits stop at each site's next bump. A spec that installs its own catch-all route ending in `route.continue()` goes past the block, and so does a redirect from a site's own URL to Google (Playwright does not route redirects). In the `ga-tag` check and the crawl, an image hit another script sends from `pagehide` gets out. Six sites with a hard-coded tag still need the tag moved or gated.

**Test changes.** Two mocks gained the browser methods the launcher calls (`route`, `newContext`); no assertion changed. `docs/runbooks/turnstile-widgets.md` had five line citations into `form-e2e.ts` renumbered.

**Mutations,** run against `tests/audits/analytics-block.test.ts` and `analytics-block-cli.test.ts` (the axe one against `tests/audits/a11y-live-spec.test.ts`), each file restored after:

| Mutant                                               | Result       |
| ---------------------------------------------------- | ------------ |
| `googletagmanager.com` left off the list (brief's 1) | red, 3 tests |
| `google-analytics.com` left off                      | red, 3 tests |
| `analytics.google.com` left off                      | red, 2 tests |
| `stats.g.doubleclick.net` left off                   | red, 2 tests |
| `google.com/g/collect` not refused                   | red, 3 tests |
| Requests aborted instead of answered                 | red, 1 test  |
| No page-side drop where the tag may load             | red, 1 test  |
| Shared Playwright config not guarded                 | red, 1 test  |
| One runner launches its browser directly             | red, 1 test  |
| The crawl's form probe clears every route            | red, 1 test  |
| The freeze ends its route with `continue()`          | red, 2 tests |
| The axe spec without its block                       | red, 1 test  |
| Deployed Lighthouse run gets no list                 | red, 1 test  |
| Shared Lighthouse config gets no list                | red, 1 test  |
| A second guard put over the first                    | red, 3 tests |
| A hand-set `access-control-allow-origin: *`          | red, 1 test  |
| `gtm.js` not let through as a loader                 | red, 1 test  |
| Shared config guards Chromium only                   | red, 1 test  |
| A runner launches through an alias                   | red, 1 test  |

Usage: recorded in the workspace journal entry for this work.
