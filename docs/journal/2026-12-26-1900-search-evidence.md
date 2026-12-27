# 2026-12-26: what the Google Indexed check says when it cannot answer (#2456)

A Search Console error on the morning a report is drafted holds that report until someone presses
"refresh preview", because the re-check before a send keeps the stored answer and never asks Google.
Nothing on the draft said so. Every note that a refresh can change now ends with that instruction,
and the two that need a grant or a property name the grant or the property.

Defects fixed on the way:

- **A stored `n/a` outlived its opt-out.** `n/a` passes the send gate, so a site put back on Search
  Console kept sending on the old exemption. The re-check now turns it to unknown without a query.
- **`accessNotConfigured` read as a missing grant.** It is a 403, so the note asked for a grant on
  the client's property when the API was off in our own Google Cloud project.
- **A refused inspection was final.** It was caught inside the first account's turn, so the second
  account was never asked. When every account is refused, the position already read is kept.
- **Two copies of "does this property cover this page".** `launch-check`'s compared scheme and host
  only and passed a `/blog/` property. It now uses the report's, moved to `search/property.ts`,
  which loads no Google library.

The refused-and-does-not-cover note is only possible for a property typed on the site. When we look
the property up, the ones that do not cover the page already say so.
