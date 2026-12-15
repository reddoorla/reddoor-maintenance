# 2026-12-15 — "Site Forms 4": the central half

**Landed:** this PR (P1-145, FIT Health Club).

"Site Forms 3" was full (10 of 10 hostnames, `tbpfit.com` the last), and FIT's Netlify hosts had nowhere to go, so the operator said to create a widget. "Site Forms 4" now exists at Cloudflare (invisible mode, sitekey `0x4AAAAAAGxh2gUt_zD5kKmz`), holding `tbpfit.com`, `www.tbpfit.com`, `fit-health-club.netlify.app` and `deploy-preview-5--fit-health-club.netlify.app`. A deploy preview is a sibling of the staging host, not a subdomain, so it takes its own slot; it can be dropped after FIT's PR lands.

This PR is the code half the runbook requires in the same change: the handler's secret list and `/health` gain `TURNSTILE_SECRET_KEY_4`. Until that variable is set on this site's Netlify env, the new entry is undefined and filtered out, so nothing changes. The agent's attempt to set it was refused by the session's permission check (a secret on the central production site), so the operator sets it from the widget's page in the Cloudflare dashboard. FIT's `PUBLIC_TURNSTILE_SITE_KEY` stays on "Site Forms 3" until then: switching first would make every FIT token unverifiable, which fails open.

The new test sets only `_4`, stubs siteverify, and asserts the handler sent that secret; removing the array line turns it red (`expected [] to deeply equal [ 'secret-four' ]`). Nothing tested the secret list before.
