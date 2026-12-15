---
"@reddoorla/maintenance": patch
---

`blux freeze` strips credential-shaped strings (Google, AWS, Stripe, GitHub and Slack keys, JWTs, private keys) from every file it writes (the frozen template, styles, slots manifest, fonts, image boxes and map config), so a third-party export's keys never reach a site repo.
