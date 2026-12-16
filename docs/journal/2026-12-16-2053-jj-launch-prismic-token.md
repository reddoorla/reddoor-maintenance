# 2026-12-16 — Julia Johnson's Prismic token joins both fleet sweeps (launch step 15)

Runbook `site-launch.md` step 15, worker half, for `julia-johnson` (live on `https://juliajohnson.biz` since 12-16 11:44am PT). `launch-check` read `prismic-token missing`: neither `fleet-prismic-drift.yml` nor `fleet-prismic-sync.yml` named `PRISMIC_TOKEN_JULIA_JOHNSON`. The name is `prismic-models julia-johnson --tokens`'s, from the site's `slicemachine.config.json` (`repositoryName: julia-johnson`), and it read `MISSING — mint this secret`.

One line in each sweep, in alphabetical place after HEDLOC. `tests/build/` passed 618 of 618. The instrument was checked by mutation: dropping the line from the sync file alone turns `fleet-prismic-sync-workflow.test.ts`'s "carries exactly the drift sweep's per-repository Prismic tokens" red, 1 failed of 27.

The secret itself is the operator's (🔴: mint the Custom Types write token in Prismic, then `gh secret set PRISMIC_TOKEN_JULIA_JOHNSON`). Until it is set, the sweeps will print `no write token` for the site, as Mantis's did before #2361. The proxy refuses `actions/secrets`, so this session could not see whether the secret already exists.

Usage: recorded in the workspace journal entry for this session.
