---
"@reddoorla/maintenance": minor
---

A submission the ingest stores now sends GA4 one `generate_lead` event, with the form's type as `form_type`. `createIngestAction` and `createIngestEndpoint` mark the response, and `initAnalytics` sends the event, so a site that uses both needs only the bump. Failed and bot-screened submissions send nothing.
