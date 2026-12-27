---
"@reddoorla/maintenance": patch
---

The fleet feed records a TLS renewal that happens with 30 to 35 days left, which is when Netlify usually renews. The deploy audit and the re-test read a stored deploy state in any letter case, as the cockpit already did.
