---
"@reddoorla/maintenance": minor
---

`registration-expiry --fleet [--write-back]` reads when each site's domain registration lapses, from RDAP, and the nightly runs it. The cockpit and the digest say so at 60 days and again at 30. A lookup that gives no date is printed as unknown, writes nothing, and shows on the cockpit as unknown after 3 days; it never reads as fine. The nightly `domain` audit is unchanged: it reads the TLS certificate.
