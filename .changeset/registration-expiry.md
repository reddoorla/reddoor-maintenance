---
"@reddoorla/maintenance": minor
---

`registration-expiry --fleet [--write-back]` reads when each site's domain registration lapses, from RDAP, and the nightly runs it. The digest says so at 60 days and again at 30, and so does the cockpit card (a launching site's card only at 30; a hosted-only site has none). A domain on hold or in redemption reads as lapsed. A domain with no date from the last 3 days is counted in one fleet-wide "unknown" item, in the digest and on the triage page; it never reads as fine. The nightly `domain` audit is unchanged: it reads the TLS certificate.
