---
"@reddoorla/maintenance": minor
---

`content-check` gains the privacy placeholder gate. A site with a `/privacy` page whose `src/lib/site-config.json` `privacy.legalName`, `privacy.contactEmail` or `privacy.effectiveDate` is empty (or whose date is not a real `YYYY-MM-DD` day) now fails a pull request into `main`, in any `mode` (Renovate's `renovate/…` pull requests only warn), with an error naming the fields and the placeholders the page would print. Into `staging`, on a push and locally it warns. A site with no `site-config.json` (MSOT) and the two starter templates are skipped with a `note:` line. No site runs it yet: a site gets it only when its `.github/workflows/content-check.yml` is re-pinned to this release with `content-check --init`, one PR per site (every site's workflow is pinned to 0.118.0 today, and some sites have no workflow at all). That rollout is separate work.

Roalson's live `/privacy` showed `[client legal name]`, `[privacy contact email]` and `[effective date]` from its 10-28 promotion to 12-10, and the literal scan, which exempts legal pages, could not see it.
