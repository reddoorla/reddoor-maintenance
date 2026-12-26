---
"@reddoorla/maintenance": minor
---

`submitToIngest` now returns ingest's verdict: `spam` and `turnstile`, both optional, so a site's server can act only on a submission that passed (send a conversion event only when `spam` is `false`). Keep them on the server.

A submission refused by ingest's rate limit now gets its own answer: status 429, copy asking the visitor to wait a minute and try again (`rateLimitedMessage` overrides it), and a log line saying the lead was not stored. Before, it looked like any other failure.

Ingest honours `extra.composedMessage` only for sites on its list, and the Mailchimp forward refuses a stored key whose datacenter is not one.
