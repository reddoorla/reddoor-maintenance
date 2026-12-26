# 2026-12-26 — Report email previews and the images a send attaches

Fixes for seven small report-email defects (commit A) and a test that pins the images each report type sends (commit B, #2404). The preview now carries the LEADS block a draft carries, read through a read-only reader that `--preview --enrich` and the selftest open, and writes nothing. The attach gate and the `cid:` rewrite now follow the HTML's own image loads (`src` or CSS `url()`), so commentary that merely names `cid:rd-check-png` no longer attaches the check or becomes a `data:` string. Why: the same text in escaped commentary arrived as `src=&quot;cid:…`, and the old `html.includes` gate attached a check for any mention of the id.

The email-images test renders all four report types with real sharp and the committed clean plate. It pins the attachment list, the check's exact bytes, and the header's format and size. It does not pin a header byte hash (JPEG encoders differ by release and CPU) or the HTML (it changes with every wording edit). The header is compared with a 48x24 pixel signature within ±6 per channel. A 16x8 grid could not separate Maintenance from Testing (max difference 9), so the grid is larger.

Not covered: the real Resend send, the GA and Search Console reads behind `--enrich`, and the Maintenance check that renders even with no checklist rows. The gate test for "no check when no image loads" uses a stubbed renderer, because a real Maintenance or Testing report always carries its check; the Launch case covers the real no-check path.

Usage: see ledger, session_013FT5PEMjsjgu6RLz9u1dR1
