# 2026-12-26: ingest tells the site's server what it decided

Landed in reddoorla/reddoor-maintenance (this PR), closing #2027, #906, #1930 and #1982. Part of the workspace brief `briefs/2026-12-26-issue-cleanup/pkg-maint-forms.md`.

**The verdict (#2027).** reddoorla.com sends a Meta conversion once ingest accepts an application, and "accepted" is also what a forged post gets. The response now carries `spam` and `turnstile`. A comment in the handler refused to echo `notifyStatus` because it would tell a bot whether it was caught. That still holds for a browser, and the caller here is a site's server holding the token, so it gets two booleans and no score or reasons. `turnstile` is true only for a token solved on the site's own host. A probe, or a lead saved during a store outage, carries neither field, so a site should never read absence as clean. **`spam === false` alone is not enough for a conversion event.** The first draft said it was; review sent a token from the attacker's own widget and one already used, and both came back `spam: false, turnstile: false`, because a token nobody can verify is let through on purpose. The text now asks for `turnstile === true` as well. The cost is that a real lead during a Cloudflare outage sends no conversion. The site half (reddoorla/reddoor-website) waits for a release.

**The 429 (#906).** The issue offered three ways to close it: count rejections, tell the visitor apart, or retry. This takes the second. Netlify refuses the request before our function runs, so only the sending site can leave a trace. It now logs that the lead was not stored, and asks the visitor to wait a minute, which is true and works. The limit itself is unchanged, as settled in #853. The note beside it now says its traffic counts cannot see a throttled minute.

**The composed-message list (#1930)** is a constant holding `reddoor`. The live store has composed rows from that one site only (8 of them). **The Mailchimp host (#1982)** must look like `us21`.

**Existing assertions changed.** Five pinned the exact accepted result and one the exact response, which now has the verdict in it. Two tests sent a composed copy as "hedloc", which is no longer believed; they send it as "reddoor".

Usage: see ledger, session_013FT5PFzJppNh2bguATroLU
