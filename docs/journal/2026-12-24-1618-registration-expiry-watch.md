# 2026-12-24: the nightly watches when each domain's registration lapses

Landed in reddoorla/reddoor-maintenance (this PR), roadmap row R26 of the workspace's Reddoor-wide review, nightly part only. Reminding a client is Erik's and Tim's, and nothing here writes to one.

The nightly `domain` audit has always read only the TLS certificate, which Netlify renews by itself. A lapsed registration takes the site and the client's email down together, and nothing watched for it. The prospect audit already had an RDAP reader, so the new `registration-expiry` command reuses it rather than adding a second one.

The first run over the real roster, read-only, answered for all 27 domains. One is inside the window: 1836dig.com, 56 days, 2027-02-18. The next is vineyardconstruction.com at 83. So the two thresholds are not noisy on today's fleet.

**Unknown is its own answer.** RDAP fails quietly: a rate limit, a registry with no server, a record with no expiry event. The command warns and writes nothing, so the stored stamp ages, and after three days the domain is counted in one fleet-wide `registration-unknown` item, the way the url probe counts its stale rows. It asks for reddoorla.com first; if even that has no date, the lookup is what broke and the run writes nothing and exits 1. A date already stored keeps alerting while lookups fail, because a registration does not get further away.

**Wider than the other audits.** It covers hosted-only, launching and building sites too, not just maintained ones. A hosted-only site has no cockpit card, so its lapse alert reaches only the digest and its own page.

**The alert is Attention, not Broken, even at 30 days.** A domain with days left still works. One already on hold is Attention here too, and the uptime and domain checks carry the Broken for a maintained site. The metric goes from 1 to 2 at 30 days, so the digest mails at each threshold and not every day between.

`registrableDomain` moved from `src/prospect/dns.ts` to `src/util/`, so the cockpit's bundle does not pull in `node:dns`.

**Review round 1** changed four things. The unknown was a Watch item per site, which the digest drops and which a hosted-only or building site has no card to show, so it reached nobody; and it stayed quiet until some lookup had worked, so a lookup that never worked said nothing. It is now one Attention item over the whole roster. A row whose url moved to another domain kept the old domain's date, so the domain is stored too. A lapsed `.com` read as a year away, because its registry renews the date by itself; a hold or redemption status now reads as lapsed. A failed fetch of IANA's server list was remembered for the whole run, so the retry could not help.

**Review round 2** was clean, minors only.

**Not covered:** a site on a TLD with no RDAP server (`.co`, `.us`, `.io` and `.me` on this date) would stand as unknown with no way to accept it; none is in the fleet. A launching site's card is quiet from 60 to 31 days; the digest is not. When one domain recovers the same night another goes unknown, the count does not rise, so the mail waits for the weekly heartbeat. Also the 45 days after a `.com`'s expiry when its owner has not paid and the registrar has not yet put it on hold. The registry's record looks the same as a paid one.
