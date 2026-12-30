# 2026-12-30 — sync-configs stops overwriting what sites added on purpose

Landed as a PR for #1007. Issue cleanup package 30.

The drift issue says to heal each site with `sync-configs`. I ran it on seven sites and read the diffs before keeping any, and most of what it wrote was harm. On data-dynamiq, revogen and erp-industrial it replaced `playwright.config.ts` with the one-line re-export. Their versions start a local server that catches the contact form's submission, so the next smoke run would have sent test enquiries to the live ingest. On espada, revogen, vineyard-custom-homes and erp-industrial it replaced `netlify.toml` to add security headers, and set Node 24 back to 22 on the way, because the template still said 22. It would have dropped redirects too, had those four had any.

`svelte.config.js`, `renovate.json` and `renovate.yml` had each met this already and got a rule of their own. This gives the remaining files the same: a Playwright config that imports the shared base and spreads it is compliant; the headers are appended to a site's file and nothing else in it changes; quotes, whitespace and trailing commas are not drift; and no `.prettierrc.json` is written where Prettier already reads another file, since it would be ignored or would override the site's own.

**What is left after it.** Dry runs on eight worktrees: only the four sites with no security headers still drift, on `netlify.toml` alone. Their fix is a question for the operator, because the template's HSTS line covers every subdomain of a client's domain for two years.

**The cost of the choice:** a site whose own Prettier config differs from the fleet's is no longer reported, and nor is a Playwright config that spreads the base and then overrides something it should not.
