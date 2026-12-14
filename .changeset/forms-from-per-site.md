---
"@reddoorla/maintenance": minor
---

A site's form emails can come from its own domain. The new `sites.forms_from` column (migration `0067_sites_forms_from`, "Forms From", editable in Site details) names the address; both the team notification ("<Site> Forms <address>") and the visitor acknowledgement ("<Site> <address>") use it, with display names and Reply-To unchanged. It is used only when it is one bare address on a domain in `VERIFIED_SENDER_DOMAINS` (`src/forms/sender.ts`: `reddoorla.com`, `roalson.com`). The dashboard refuses any other value at save, and the send path falls back to `forms@reddoorla.com` with a warning, so mail never goes out From a domain that would fail DMARC. Adding a domain is a PR, made after Resend reads it `verified`. Unset, every site sends from `forms@reddoorla.com` as before.
