# 2026-12-26: 17 prospect-audit issues in one PR (issue cleanup 23)

Landed in reddoorla/reddoor-maintenance. It closes #2267, #2271, #2274, #2283, #1474, #1960, #1961, #2263, #2264, #2265, #2268, #2270, #2278, #2279, #2280, #2259 and #2262.

**Why one PR.** Most of the issues share `crawl.ts`, `goals.ts` and `site-checks.ts`, and the cleanup lead wants as few landings as possible.

**The price rule went to its own PR.** #2276 and #2277 were in this one through five review rounds. Rounds 3, 4 and 5 each found one major, each caused by the fix before it, and all in that rule. Everything else was clean, so the rule was split off and `goals.ts` keeps `main`'s. The operator chose the split on 2026-12-28, over another round on the whole PR or dropping the rule.

**"Not measured" can turn into "missing".** #2271 asked for the home page to be found by address, because a home page robots.txt disallows leaves some other page first in the list. Applied everywhere, that made the contact-page check read no links at all, and call a form missing while the contact page had gone unread. That check wants the site's menu, which any page carries, so it still reads page one.

**A redirect does not make two addresses one page.** #2271 asked for `/` to share the seat of the `/?lang=en` it redirects to. Doing that for every redirect lost real pages: `/contact` that lands on another host's `/` was never read, and `/` that goes to `/en/` was then reported missing from the sitemap. The rule now holds only when the path stays the same and the address carries no sort or campaign key.

**Beliefs corrected.** `p=reject; pct=0` is not "enforces nothing": the mail `pct` leaves out gets the next policy down, quarantine (RFC 7489 6.6.4). Only `p=quarantine; pct=0` enforces nothing. The mocked "absent" row in `gen-report-shapes` has never come out as absent, because the mock crawl cannot learn the size of the site.

**Accepted as they are.** The operator's answer for #2262 (a `--technical` run is stored as partial, takes a cap slot and drops its measured fixes) is a line beside each piece of code. #1474's shared limit of 120 report views a minute stays, on a defaulted decision.

**Left open.** #2284: the website's withheld-topic list has to change first (reddoorla/reddoor-website#396). The website also mirrors the DMARC and framing rules in `src/lib/report/technical/model.ts`, and its producer fixtures need regenerating.

Usage: $18.29, 1,996/227,246 tokens, 24,507,361/1,435,240 cache, rate limit allowed_warning (the first session, at 2:55pm PT 12-26); and $2.63, 92/14,388 tokens, 6,273,637/135,171 cache, rate limit allowed (the second, just before landing).
