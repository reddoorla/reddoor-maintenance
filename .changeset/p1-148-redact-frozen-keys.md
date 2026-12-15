---
"@reddoorla/maintenance": patch
---

`blux freeze` strips credential-shaped strings (Google, AWS, Stripe, GitHub and Slack keys, JWTs, private keys) from the frozen template, styles and map config before writing them, so a third-party export's keys never reach a site repo.
