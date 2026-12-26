# 2026-12-26: 19 prospect-audit issues in one PR (issue cleanup 23)

Landed in reddoorla/reddoor-maintenance. It closes #2267, #2271, #2274, #2276, #2277, #2283, #1474, #1960, #1961, #2263, #2264, #2265, #2268, #2270, #2278, #2279, #2280, #2259 and #2262.

**Why one PR.** Most of the issues share `crawl.ts`, `goals.ts` and `site-checks.ts`, and the cleanup lead wants as few landings as possible.

**The price rule was written twice, then cut twice.** #2277 is one penalty word cancelling a real price within 60 characters. The first version modelled which amount each penalty governs: how far it reaches back, what ends the reach, what negates it. It passed every sentence in both issues. On a reviewer's 112 sentences it fixed 21 of the old mistakes and made 16 new ones: "a $35 fee for late or missed appointments" was quoted as the price. The version that landed asks one question: do the words right before the amount state a price ("haircuts from $45"), with no charge word among them? If so it is a price. Everything else keeps the old rule.

#2276's recited law got a second mechanism, which cancelled every amount for 300 characters after "penalties include". Review went back and forth on it for three rounds: with one exception it quoted penalties, without it a law firm lost "traffic ticket defense from $199". It was deleted. The issue's sentence needs only that "fines ranging from" and "no less than" mark a penalty once an offence word has come before them.

Over the 387 sentences the reviewers wrote, no real price that the old rule found is lost. About ten penalties the old rule left out are now quoted, all in wordings that name the charge as something else ("After a no-show, … holds start at $50"). A longer word list would not end that.

**"Not measured" can turn into "missing".** #2271 asked for the home page to be found by address, because a home page robots.txt disallows leaves some other page first in the list. Applied everywhere, that made the contact-page check read no links at all, and call a form missing while the contact page had gone unread. That check wants the site's menu, which any page carries, so it still reads page one.

**A redirect does not make two addresses one page.** #2271 asked for `/` to share the seat of the `/?lang=en` it redirects to. Doing that for every redirect lost real pages: `/contact` that lands on another host's `/` was never read, and `/` that goes to `/en/` was then reported missing from the sitemap. The rule now holds only when the path stays the same and the address carries no sort or campaign key.

**Beliefs corrected.** `p=reject; pct=0` is not "enforces nothing": the mail `pct` leaves out gets the next policy down, quarantine (RFC 7489 6.6.4). Only `p=quarantine; pct=0` enforces nothing. The mocked "absent" row in `gen-report-shapes` has never come out as absent, because the mock crawl cannot learn the size of the site.

**Accepted as they are.** The operator's answer for #2262 (a `--technical` run is stored as partial, takes a cap slot and drops its measured fixes) is a line beside each piece of code. #1474's shared limit of 120 report views a minute stays, on a defaulted decision.

**Left open.** #2284: the website's withheld-topic list has to change first (reddoorla/reddoor-website#396). The website also mirrors the DMARC and framing rules in `src/lib/report/technical/model.ts`, and its producer fixtures need regenerating.
