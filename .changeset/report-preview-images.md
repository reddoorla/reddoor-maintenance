---
"@reddoorla/maintenance": minor
---

The dashboard's report preview shows its images. A stored body references the header and the checklist ticks as `cid:` email attachments, which a browser cannot load; the preview now swaps them for `data:` URIs of the bytes the send attaches. The header the send attaches (the plate stamped with the report type's headline, downscaled) is stored beside the body in the new `reports.preview_header` column (migration 0068) by the draft, Refresh preview and the nightly re-date; a body stored before falls back to the site's plate. The sent email is unchanged.
