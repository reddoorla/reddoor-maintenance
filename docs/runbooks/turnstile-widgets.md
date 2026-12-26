# Runbook — Turnstile widgets, hostnames, and capacity

**Read this before putting `PUBLIC_TURNSTILE_SITE_KEY` on a new site.** A
Turnstile sitekey is bound to a list of hostnames, and a sitekey served from a
hostname that is not on its widget's list does not degrade — it throws
`TurnstileError: [Cloudflare Turnstile] Error: 110200`, renders no iframe, and
mints **no token at all**. On a site with `Require Turnstile` on, that buckets
100% of real leads (see
[require-turnstile-rollout.md](require-turnstile-rollout.md)).

Nothing in this repo touches the Cloudflare allowlist, and the only check that
sees the failure is the nightly `form-e2e` probe, on sites that declare
`forms.testMode` (see below); `/health` only knows whether the env var
is a non-empty string. **Allowlisting the hostname is a manual step, and it is
the step that gets skipped.**

## Why you cannot just copy a sitekey from `.env`

A widget holds **10 hostnames** on the free tier (20 widgets, so 200 total).
`.env`'s `TURNSTILE_SITE_KEY_1` is widget **"Forms 1"**, which has been **full
since before this runbook existed**. Copying it into a new site produces exactly
the silent-110200 state above, and did on 2026-09-04
([#689](https://github.com/reddoorla/reddoor-maintenance/issues/689)). Treat the
`.env` values as the _secrets for verification_, never as a source of a sitekey
for a new site.

Get the sitekey from the widget that actually has room. Every apex + `www` pair
is **two** hostnames, and a `*.netlify.app` staging host is a third — a site
that will later move to a custom domain therefore wants two slots reserved.
Deploy-preview hosts (`deploy-preview-N--site.netlify.app`) are siblings, not
subdomains, so they are **not** covered by the staging host and previews render
no widget. That is expected.

## Adding a site

1. **List the widgets and their spare capacity** (read-only):

   ```bash
   node -e '
   const a=process.env.CLOUDFLARE_ACCOUNT_ID,t=process.env.CLOUDFLARE_PAT;
   fetch(`https://api.cloudflare.com/client/v4/accounts/${a}/challenges/widgets?per_page=50`,
     {headers:{Authorization:`Bearer ${t}`}}).then(r=>r.json()).then(d=>{
       for (const w of d.result)
         console.log(w.name.padEnd(16), w.sitekey, `${(w.domains||[]).length}/10`,
                     (w.domains||[]).join(" "));
     })'
   ```

2. **Pick a widget with at least two free slots**, or create a new one if none
   has room. A new widget is only useful once central can verify its tokens:
   `netlify/functions/form-ingest.mts` reads a fixed list
   (`TURNSTILE_SECRET_KEY`, `_2`, `_3`, …), so a new widget means **a new env
   var on the central Netlify site AND a line in that array, in the same
   change**. Miss the code half and every token from that widget is
   `invalid-input-secret` against all known secrets → `"unverifiable"` →
   fail-open: no leads lost, but the gate is silently off for that site.

3. **Add the hostnames** (apex, `www`, and the `*.netlify.app` staging host if
   the site is still pre-launch).

4. Set `PUBLIC_TURNSTILE_SITE_KEY` on the site's Netlify env and redeploy.

5. **Prove it from a browser — this is the only real check.** `/health` cannot
   do it and neither can a sitekey-only inspection; Cloudflare exposes no API to
   validate a sitekey against a hostname (`siteverify` takes tokens, not
   sitekeys). Load the live form in an ORDINARY browser and confirm one thing:

   > `input[name="cf-turnstile-response"]` has a **non-empty** value.

   That is the whole test. A token is ~770 characters and appears a second or
   two after load.

   **Do not check for an iframe.** The fleet's widgets are `invisible` mode,
   which solves without leaving one: a healthy VLF widget was measured with
   **zero** iframes under `.cf-turnstile` and a valid 773-character token in the
   same instant. An iframe count is not a health signal in either direction.

   **A driven browser cannot do this for you.** Cloudflare answers an automated
   Chromium with error **600010** — challenge failed — even when the
   configuration is perfect. Measured 2026-09-04 across three harnesses: the
   known-good `reddoorla.com` canary reported 600010, Playwright's Chromium
   reported it headed and headless alike, and the same page in an ordinary Chrome
   window minted a token that `siteverify` accepted. **600010 from automation
   tells you nothing** — do not read it as a defect, and do not read a green
   `form-e2e` as proof of this step either.

   What automation CAN prove is the negative, and it is the one that matters:

   > **110200 is never ambiguous — it means the hostname is not on the widget.**

   Unlike 600010 it does not depend on the browser being human: it is a
   domain-binding rejection, emitted before any challenge is attempted. The nightly
   `form-e2e` probe writes a `fail` on it where it opens a browser; see below.

## What is NOT watching this (corrected 2026-09-04)

Two claims written into this runbook and into
[#689](https://github.com/reddoorla/reddoor-maintenance/issues/689) the same day
were **wrong**. Both overstated the coverage, which is the dangerous direction,
so they are corrected here rather than quietly edited away.

**1. `form-e2e` does NOT swap the sitekey.** The earlier text said it "swaps in
Cloudflare's always-pass test sitekey … it exercises the form, never the real
widget". Read the code: `CF_TEST_SITEKEY` (`src/audits/form-e2e.ts:21`) reaches
exactly one expression — `` const tokenValue = `testmode-${testSitekey}` ``
(`:1758`) — which is injected at `:1968` as the **value** of a hidden
`cf-turnstile-response` input. Nothing writes `data-sitekey` and nothing calls
`page.route`; the one `addInitScript` installs the testMode marker guard
(#1736), which sets that same token value and never touches the widget. **The site's real widget renders with its real
key on every nightly run**, which the code's own comment at `:2093–2095` already
knew: "the Turnstile widget inserts its OWN input with that name while it
renders (an erroring widget included)".

So the nightly probe was then generating the evidence and discarding it. It
launches a browser against 6 sites' live contact forms (the audited fleet is 13;
7 refuse at the `forms.testMode` preflight, `form-e2e.ts:1688–1694`). Wiring the
110200 observation into a verdict was the open work, since done (below).

**2. The smoke suite's 110200 guard cannot fire in the fleet run.**
`src/recipes/smoke-suite/template.ts` really does keep an uncaught
`TurnstileError` out of its allowlist — but `fleet-smoke` is **clone-based**: it
clones each site and runs the site's own `pnpm test:smoke` against a local dev
server (`.github/workflows/fleet-smoke.yml:3-8`). `PUBLIC_TURNSTILE_SITE_KEY` is
a Netlify env var and is not in the clone, so the starter's `TurnstileWidget`
renders nothing, no widget initialises, and no `TurnstileError` is ever thrown.
The guard is correct and, as the fleet is configured, **inert**. It defends a
site's own CI only where that key is present.

**Since 2026-09-04 `form-e2e` no longer ignores it.** It owns the `Turnstile
widget` column and writes a verdict from what a real browser saw on the real
hostname:

| what the nightly probe saw                            | verdict                        |
| ----------------------------------------------------- | ------------------------------ |
| `/health` says no sitekey deployed                    | `fail`                         |
| an uncaught `110200` on the live page                 | `fail`                         |
| the mount point **and** a 2xx for Cloudflare's api.js | `pass`                         |
| a key is set but no widget was on the page            | `null`                         |
| a 2xx never came for api.js (CSP, 5xx, egress)        | `null`                         |
| the sitekey is invalid, deleted or disabled           | `null`                         |
| the probe never opened a browser here                 | `null` (clears a legacy value) |

An empty cell therefore no longer means "nobody looked and nothing was there
before" — since 2026-09-04 it most often means the probe looked and could not
tell, or never got to look and cleared what `function-health` had left. Every
`null` row is the amber `turnstile-unverified` watch, never a red.

**`pass` means "deployed and not mis-hostnamed" — not "a human can solve it".**
Nothing automated can establish the latter, so step 5 above is still the only
proof of that, and is still worth doing once per hostname.

**PRECONDITION, and it is new:** the verdict only exists for sites the probe
opens a browser on, which means sites that declare `forms.testMode` in `/health`.
**Roll out testMode forwarding before you check `Require Turnstile`**, or the
gate is on with nothing verifying the widget — the cockpit will say exactly that
(the amber `turnstile-unverified` watch), which is honest but is not cover.

`/health` still sees only an env var, and the smoke suite still sees a keyless
local build. Neither is a Turnstile check.

## At launch (custom domain)

Moving a site from `*.netlify.app` to its real domain **breaks Turnstile until
the new hostname is added**, in exactly the silent way described above. Add the
apex and `www` to the widget as part of the domain cutover, before or alongside
the DNS change, and re-run step 5 against the new host.

## Current allocation

| widget         | env var (central)        | notes                                     |
| -------------- | ------------------------ | ----------------------------------------- |
| `Forms 1`      | `TURNSTILE_SECRET_KEY`   | **full** — never take a sitekey from here |
| `Site Forms 2` | `TURNSTILE_SECRET_KEY_2` | near full                                 |
| `Site Forms 3` | `TURNSTILE_SECRET_KEY_3` | created 2026-09-04, full by 2026-12-15    |
| `Site Forms 4` | `TURNSTILE_SECRET_KEY_4` | created 2026-12-15 (FIT Health Club)      |

Run the command in step 1 for the live counts; this table goes stale.
