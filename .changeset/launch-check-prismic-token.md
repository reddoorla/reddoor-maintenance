---
"@reddoorla/maintenance": minor
---

`launch-check` gains a ninth step, `prismic-token`. For a site with a Prismic repository, it reads the repository name from the site's own `slicemachine.config.json` or `prismic.config.json` on GitHub, then checks that both fleet Prismic sweeps (`fleet-prismic-drift.yml` and `fleet-prismic-sync.yml`) carry its `PRISMIC_TOKEN_<NAME>: ${{ secrets.PRISMIC_TOKEN_<NAME> }}` line on reddoor-maintenance `main`. A missing line reads `missing`, and a failed read reads `unverified`, so `launch` stops until the line exists or the step is named in `--allow-missing`. A site with no Prismic repository the sweeps cover reads `ok`; a row with no Git repo reads `missing`. Whether the secret itself is set cannot be read here and stays a runbook step (`site-launch.md` step 15).

Mantis Landscaping went live on 2026-12-09 without its line, and the next night's sync failed on it (#2361).
