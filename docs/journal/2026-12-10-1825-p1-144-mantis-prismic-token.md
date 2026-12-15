# 2026-12-10 — P1-144: Mantis's Prismic token line, and a launch-check step that refuses the next one

Landed in reddoorla/reddoor-maintenance#2363. The issue is #2361; the minor filed from review is #2364.

Mantis Landscaping went `maintained` at its 12-09 go-live send. At 10:14pm PT that night, `fleet-prismic-sync` run 48485490932 failed with `no write token for Prismic repository "mantis-landscaping"`. Neither sweep workflow had a `PRISMIC_TOKEN_MANTIS_LANDSCAPING` env line, and `site-launch.md` never mentions Prismic, so nothing at launch asked for one. This is the third time a site's first sweep has found its token line missing: vida-legacy on 09-30, roalson-interests on 10-29, and now Mantis.

`prismic-models --fleet turso --tokens`, run live on 12-10, lists 15 Prismic repositories among the inventory's sites. Mantis was the only one with no line. Every row read MISSING in the container only because the container holds none of the secrets.

**The brief's Done-when 2 could not be met as written.** It asked for a test that fails when a `maintained` Prismic site has no token line. Which sites are `maintained` lives in Turso, and each site's Prismic name lives in its own repo. The test setup strips the Turso credentials, and `prismic-model-delivery.md` already said "no test can see this class".

Mutation 2 (the line removed from both workflows) proved the gap: 863 tests passed, 1 was skipped, and none went red. I asked. My pick was to pin Mantis in a test and file a guard as a follow-up. **The operator chose to build the guard in this PR** (workspace `decisions/2026-12-10-1736-p1-144-coverage-test-shape.md`).

The guard is a ninth `launch-check` step, `prismic-token`:

- It reads the site's `repositoryName` from its config at HEAD, with the sweep reader's own rules. `readPrismicConfig` became a wrapper over a source-agnostic `resolvePrismicConfig`.
- It then finds the exact `PRISMIC_TOKEN_<NAME>: ${{ secrets.PRISMIC_TOKEN_<NAME> }}` line in both workflows on `main`.
- `launch` refuses until the step reads `ok`.

It cannot see the secret, so runbook step 15 still carries that.

**Belief corrected on contact: an authenticated read was the wrong transport.** The first build read through `gh api` and passed every unit test. Live, it read `unverified` for every site, MSOT included. The container has no GitHub token, and a dummy token got `HTTP 403 … not enabled for this session`: the proxy answers only for repos attached to the session. So the cloud PM pass would have turned every Prismic site NOT READY.

The fix: the fleet repos and maintenance are public, so the step reads raw.githubusercontent.com with no token. That raises a new ambiguity, because a 404 there can mean "file absent" or "repo private or gone". A 404 on both config files now reads "no Prismic" only when the repo's `package.json` answers as a JSON object. The failure-modes review counted 25 fleet repos; all have one.

Live controls on 12-10, against `main`:

- MSOT and vida-legacy-foundation read `ok`.
- 1836dig (no Prismic) reads `ok`.
- mantis-landscaping reads `missing`, naming both workflows. That is correct until this PR merges.

**Review.**

- **Round 1** was dirty. Three Opus lenses found one major and the rest minors:
  - The major: no test pinned which repo the step reads. A mutation to `row.name` stayed green.
  - The one false-pass path: a 200 `package.json` that is not JSON read as "no Prismic".
  - An empty or HTML 200 workflow body read as "line missing".
  - `prismicTokenEnvName` could throw out of the step.
  - A duplicate owner/repo regex where `isOwnerRepo` already exists.
  - A blank Git repo read `unverified`. It is now `missing`, because the sweeps cannot clone such a site.

  A Haiku fixer folded them all in.

- **Round 2** was clean. Seven reverted-fix mutations each went red. Its one minor, the step trimming a Git repo the sweeps do not trim, went to #2364. Its wording nits were folded in, apart from one error message that two tests pin by text.

Mutations:

1. Mantis's line removed from sync only: the identical-list test and the live-workflow case go red.
2. Removed from both: the live-workflow case goes red.
3. `hasSweepTokenLine` always true: 8 tests go red.
4. Any secret accepted: 2 go red.
5. The `package.json` probe dropped: 1 goes red.

The secret `PRISMIC_TOKEN_MANTIS_LANDSCAPING` is the operator's (🔴). This session cannot read secrets, so whether it is set is unknown. #2361 closes on the first green sync after both the secret and this PR are in.

Usage: $9.31, 4433/126035 tokens, 28698598/715751 cache, rate limit allowed (seven_day). Read at 10:25am PT, before landing, so it leaves out the landing itself.
