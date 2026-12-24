---
"@reddoorla/maintenance": minor
---

The "Google Indexed" check asks Search Console's URL Inspection whether the home page is in Google's index. Before, it read the brand search's rank. A page Google left out, or no answer, now blocks a Maintenance send, with the reason beside the check. A site that accepts `no search console` reads `n/a` and is not blocked. A page-1 rank still shows in the email's row when the check passes.
