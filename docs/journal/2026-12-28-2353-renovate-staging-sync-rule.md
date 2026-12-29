# `sync-configs` would have undone the staging sync rollout

The staging sync job (R64, rolled out to the staging-flow sites from 2026-12-28) puts one
`packageRules` entry in a site's `renovate.json`, so Renovate leaves the shared workflow at `@main`.

- **What was wrong.** `renovateConfigCompliant` allowed exactly two keys, so that third key read as drift. The
  next `sync-configs`, `self-updating` or `launch` on such a site would have replaced the file with the template:
  the rule gone, and on sites that extend it the `renovate-staging-flow` preset too, so majors would go to `main`
  instead of `staging`. It is the same failure the check was written to stop for the preset itself.
- **How it was found.** alamo-anatomy, the trial site, already carried the entry. The review
  of the rollout PRs ran the check on the 17 changed files: compliant before, drifted after. With the fix all 17
  are compliant.
- **Why one exact entry, not any `packageRules`.** The check exists so a site cannot drift on its own. Only this
  rule is accepted, with a free `description`; two rules, another package or `enabled: true` are still drift.
- **Runbook, and a claim that was wrong.** The first draft said a revert made on `main` alone always reaches
  `staging`. Review ran it: that holds for source files, but a reverted `^` bump looks to the lockfile check like a
  version put back, so `staging` silently keeps the newer version (`ms` 2.1.3 against `main`'s 2.0.0) and the next
  promotion ships it again. With the `package.json` range changed as well, the job opens an issue. The runbook now
  says to revert a dependency on `staging` too. The silent case is the job's behaviour, unchanged here (#2522).
- **Held sites.** `staging` must require `ci / ci` before a site gets the job. julia-johnson and reddoor-website do
  not require it, and were held.
