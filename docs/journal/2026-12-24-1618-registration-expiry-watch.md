# 2026-12-24: the nightly watches when each domain's registration lapses

Landed in reddoorla/reddoor-maintenance (this PR), roadmap row R26 of the workspace's Reddoor-wide review, nightly part only. Reminding a client is Erik's and Tim's, and nothing here writes to one.

The nightly `domain` audit has always read only the TLS certificate, which Netlify renews by itself. A lapsed registration takes the site and the client's email down together, and nothing watched for it. The prospect audit already had an RDAP reader, so the new `registration-expiry` command reuses it rather than adding a second one.

The first run over the real roster, read-only, answered for all 27 domains. One is inside the window: 1836dig.com, 56 days, 2027-02-18. The next is vineyardconstruction.com at 83. So the two thresholds are not noisy on today's fleet.

**Unknown is its own answer.** RDAP fails quietly: a rate limit, a registry with no server, a record with no expiry event. The command warns and writes nothing, so the stored stamp ages, and after three days the cockpit says the expiry is unknown (Watch). It asks for reddoorla.com first; if even that has no date, the lookup is what broke and the run writes nothing and exits 1. A date already stored keeps alerting while lookups fail, because a registration does not get further away.

**Wider than the other audits.** It covers hosted-only, launching and building sites too, not just maintained ones. A hosted-only site has no cockpit card, so its alert reaches only the digest.

**The alert is Attention, not Broken, even at 30 days.** The site still works. The metric goes from 1 to 2 at 30 days, so the digest mails at each threshold and not every day between.

`registrableDomain` moved from `src/prospect/dns.ts` to `src/util/`, so the cockpit's bundle does not pull in `node:dns`.
