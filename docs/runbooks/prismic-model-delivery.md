# Runbook — Prismic model delivery (headless, through CI)

**Goal:** a Prismic custom-type or slice-model change rides a normal pull request. The PR check posts the model delta as a comment, merging to `main` pushes those models to Prismic through that site's own workflow, and a nightly read-only sweep alarms on anything that diverged out of band. Nobody opens Slice Machine to _deliver_ a schema change.

The classification lives in [`AUTONOMY.md`](../../AUTONOMY.md): the CI push on a merged PR is 🟢, model **deletes** are 🔴, any fleet-wide model push outside a site's own CI is 🔴, and minting or rotating a write token is 🔴 like every other secret in this repo.

---

## 1. How a model change ships

1. Edit `customtypes/<id>/index.json` (custom types) or `<slice library>/<Dir>/model.json` (slices — the library path is read from each repo's `slicemachine.config.json`, fleet-uniform at `./src/lib/slices` but never assumed).
2. Open a PR. The site's `.github/workflows/prismic-models.yml` calls the reusable workflow, whose `dry` job runs `reddoor-maint prismic-models --comment-file prismic-models.txt` and posts the report as a PR comment. That job **cannot** write: it never passes `--apply`, and it holds no step that would.
3. Merge. The `apply` job runs on `push` to `refs/heads/main` only and pushes the models. It creates and updates; it never deletes. A model that exists only in Prismic is reported, never touched.

Authoring in Slice Machine locally is fine — commit what it writes. **Do not click Push in Slice Machine.** The nightly drift check is what catches it if somebody does.

### The comment is the review artifact

The comment step runs `if: always()`, deliberately: a dry run exits non-zero on a dead token, an unreadable Prismic repository, or a report whose own inputs disagree — exactly the PRs where "no comment appeared" is worst. If the CLI dies before writing its report at all, the step posts a `⛔ NO REPORT` comment and fails, rather than letting a stale file from a re-used workspace read as a fresh, passing one.

A repo with no Prismic in it gets a short "not a Prismic site" comment and a green check. That is not suppressed on purpose — a second answer to "is this a Prismic site" living in YAML could disagree with `readPrismicConfig`, and the day it did, a real site's model PR would silently lose its review comment.

### What a red PR check means

Every exit from the command is a verdict somebody acts on, so "I could not read X" never exits 0. The five that bite:

| Symptom                                          | Exit | Means                                                                                                             |
| ------------------------------------------------ | ---- | ----------------------------------------------------------------------------------------------------------------- |
| checkout unreadable / `.git` but no working tree | 1    | a typo'd path or a killed clone — **not** "no Prismic here"                                                       |
| no config file at all                            | 0    | a genuine skip; the reusable workflow legitimately runs on repos with no Prismic                                  |
| config present and broken                        | 1    | names the file. Never the skip above.                                                                             |
| local models unreadable                          | 1    | names the file. Never "this repo declares no models" — under `--apply` that would push from a half-read checkout. |
| remote unreadable                                | 1    | quotes the API error. Never an empty remote, which would sort every local model into `toCreate` and push the lot. |

---

## 2. What this pipeline will NOT deliver: a pure field reorder

`canon()` sorts object keys before comparing, because Prismic hands its copy back through its own serializer and key order there means nothing. The consequence is exact and worth stating plainly:

> **Reordering fields inside a custom type or a slice model is invisible to the diff.** The PR comment will say the site is in sync, and nothing will be pushed.

Object keys only. Array order is preserved (`canon` maps arrays, it does not sort them), so reordering `variations` or `thumbnails` entries _does_ diff and _does_ deliver.

This is not new behaviour to work around — Slice Machine had the same blindness: a pure key reorder staged nothing there either, which is why the old workaround was to pair it with a semantic tweak. Two ways to land a reorder:

- **Pair it with a semantic change** (a placeholder or label edit is enough). The diff is blind to order, but the _push_ is not: `sendModel` sends the model file's JSON verbatim, so once anything makes the model differ, the whole body — in its new order — goes to Prismic.
- **Reorder in the Prismic dashboard together with a semantic change, then sync it back**: `reddoor-maint prismic-sync <site>` (§12) writes Prismic's whole body, in Prismic's order, over the local file; review the diff and land it as an ordinary PR. A reorder alone is invisible to the sync too, for the same reason as above. (Until 2026-10-04 this line named `--pull`, which adopts only models that exist only in Prismic and so never carried a reorder of an existing model.)

---

## 3. Minting a write token

Prismic dashboard → the repository → Settings → API & Security → create a **write token** for the Custom Types API. Two things it is not: not a content/document API token, and not the `PRISMIC_TOKEN` the Prismic CLI uses — that one is an undocumented _user session_ token that cannot bootstrap CI auth and never refreshes from the environment.

**A new repository keeps API & Security closed** until the dashboard's "connect via CLI" onboarding step is done. Do that first with the one sanctioned `prismic init` in §11: from a throwaway starter clone, as the operator, never in the site's repo.

The token is sent as `Authorization: Bearer <token>` plus a `repository: <repositoryName>` header against `https://customtypes.prismic.io`.

**Expiry is undocumented.** Nobody knows whether these tokens expire, so the design assumes they can: an expired token surfaces as a repo that suddenly fails to READ, which the nightly writes as an `unknown` verdict and the digest raises as "Prismic model check could not run" — deliberately different wording from drift, because a dead secret sends you to fix a secret, not a model.

### The names come from the Prismic repository, not the repo directory

The central sweep needs one `PRISMIC_TOKEN_<PRISMIC REPOSITORY NAME>` per Prismic repository, upper-snaked. The live list is what `prismic-models --fleet turso --tokens` prints; the two sweep workflows map each one by hand, and a site missing from them fails its first night as `maintained` (`mantis-landscaping`, #2361). Some do not match their GitHub repo's name, and those are exactly the ones a list written from repo names gets wrong:

| GitHub repo                  | Prismic repository        | Secret                                  |
| ---------------------------- | ------------------------- | --------------------------------------- |
| `medical-solutions-of-texas` | `msot`                    | `PRISMIC_TOKEN_MSOT`                    |
| `reddoor-website`            | `reddoor-la`              | `PRISMIC_TOKEN_REDDOOR_LA`              |
| `data-dynamiq`               | `reddoor-wireframer`      | `PRISMIC_TOKEN_REDDOOR_WIREFRAMER`      |
| `williamson-construction-co` | `williamson-construction` | `PRISMIC_TOKEN_WILLIAMSON_CONSTRUCTION` |
| `vida-legacy-foundation`     | `vida-legacy`             | `PRISMIC_TOKEN_VIDA_LEGACY`             |
| `beachfront-dentistry`       | `48bb12d1`                | `PRISMIC_TOKEN_48BB12D1`                |

The last one is a hash, not a name. An early draft of the nightly hardcoded `PRISMIC_TOKEN_MEDICAL_SOLUTIONS_OF_TEXAS` and omitted `reddoor-la`, `reddoor-wireframer` and `48bb12d1`; those secrets would never have resolved, four live sites would have reported MISSING, and the failure would have looked like a credentials problem rather than a naming one.

**Never hand-write the list.** The authority is:

```bash
reddoor-maint prismic-models --fleet turso --tokens
```

It prints one row per site — repo, Prismic repository, the exact env var, and a verdict — derived from each site's own config. It is read-only, it never calls Prismic, and it never prints a token value.

Read the verdicts precisely:

- **`MISSING — mint this secret`** — the environment variable is unset or blank.
- **`PRESENT (not verified)`** — exactly that, and no more. Nothing has exercised this token against the API; the doctor reads the environment for emptiness only. To find out whether a token actually works, run `reddoor-maint prismic-models <site>` in the site, which performs a real read.
- **`CANNOT TELL — …`** — this checkout could not be read. **Not** a site without Prismic; nothing was established about its secret at all.
- **`no Prismic config (skipped)`** — this site needs no token.

The renderer also has `OK` and `PRESENT BUT 403/FAILED` states, but no current code path produces them: every probe sets `reads: null`. Treat them as reserved until something verifies tokens against the API.

Two refusals in the doctor are load-bearing and should be read as findings, not noise: an inventory that resolved nobody is refused rather than printed as an empty (finished-looking) checklist, and a run in which not one site's requirement was established is refused outright — "every site says it has no Prismic config" is what an emptied set of checkouts looks like, and it prints as a confident "this fleet needs no secrets at all".

---

## 4. Distributing tokens — 🔴, operator only

Two destinations, two names, both deliberate:

- **Per site repo**, for that repo's own delivery workflow:
  `gh secret set PRISMIC_WRITE_TOKEN --repo reddoorla/<repo>` — the generic name every site's code already reads, and what the reusable workflow declares as a required secret.
- **Central**, for the nightly fleet sweep:
  `gh secret set PRISMIC_TOKEN_<REPOSITORY NAME> --repo reddoorla/reddoor-maintenance` — per Prismic repository, from the table/command above.

  **Minting is only half of it.** A central secret is read by nothing until a matching line exists in the `env:` block of [`.github/workflows/fleet-prismic-drift.yml`](../../.github/workflows/fleet-prismic-drift.yml) and of [`.github/workflows/fleet-prismic-sync.yml`](../../.github/workflows/fleet-prismic-sync.yml) (a test keeps the two lists identical):
  `PRISMIC_TOKEN_<REPOSITORY NAME>: ${{ secrets.PRISMIC_TOKEN_<REPOSITORY NAME> }}`. Add it in the same change as the mint. `PRISMIC_TOKEN_29_NAVY` was minted without one and sat unread until #746. No test can see this class — nothing in CI can enumerate GitHub secrets or read which sites are `maintained` — so the guards are this step and, since 2026-12-10, `launch-check`'s `prismic-token` step, which refuses a launch while either workflow lacks the site's line (it cannot see the secret).

Fleet mode sets `allowGenericToken: false` and refuses `PRISMIC_WRITE_TOKEN` on purpose: one generic token in an environment that iterates every repository would attach the wrong client's credential to every site after the first.

---

## 5. Rolling the delivery workflow out to a site

The reusable workflow's **source of truth is [`workflows/reusable/prismic-models.yml`](../../workflows/reusable/prismic-models.yml) in this repo** — authored here so it is tested and reviewed in the same PR as the CLI it calls (`tests/build/reusable-prismic-workflow.test.ts` executes the file's own comment step and measures the bytes it produces). It is copied into `reddoorla/.github` and tagged. **Edit it here and re-publish; never edit it there.**

`reddoor-maint prismic-ci [site]` lands the small caller workflow in a site repo as a PR. It refuses, per site, when:

- the reusable-workflow pin is unresolved (see below);
- the repo has no `PRISMIC_WRITE_TOKEN` secret (it would red the repo on its first model PR), or the secrets list cannot be read for any reason other than the one below.

**From a cloud session** the proxy refuses every Actions-secrets path, so the recipe cannot see the secret at all. There, and only for that exact refusal, it opens the PR anyway and says so in the PR body. The gate moves to the PR itself. The caller workflow triggers on its own path for `pull_request` (never for `push`), so the install PR runs the dry job, which calls Prismic with the token:

- no token exits 1 ("no write token");
- a dead token goes red;
- `land-prs` merges only `CLEAN`.

A green install PR therefore proves the token can read this repository's models, which the name lookup never did. Write access is first exercised by the apply job on the next model merge. Minting and setting the token stays the operator's (🔴). (#1113)

The recipe also refuses when:

- the repo's default branch is not `main` (the apply job guards `refs/heads/main`, so merged model changes would never reach Prismic);
- the working tree is dirty, or a delivery PR is already open.

### The pin — and what an unresolved one does

`src/recipes/prismic-ci/template.ts` pins the reusable workflow by 40-hex SHA. Between one `reddoorla/.github` release and the next it can hold the placeholder `UNRESOLVED-publish-and-tag-reddoorla-dot-github-first`, which is deliberately not SHA-shaped: a placeholder that looked like a real commit would be indistinguishable in review and would install a workflow referencing a nonexistent commit into every client repository it is rolled out to, failing at workflow-load time on every model PR with an error naming neither the file nor the reason.

While it is unresolved, `isPinResolved()` is false and **`prismic-ci` refuses on every site — including under `--dry`, which exits non-zero rather than previewing a rollout that cannot happen**. To resolve: publish and tag the workflow in `reddoorla/.github`, then set `REUSABLE_WORKFLOW_PIN.sha` to `gh api repos/reddoorla/.github/commits/<tag> --jq .sha` and `.tag` to that tag. Then propagate — see "After every `reddoorla/.github` tag" below.

**Currently RESOLVED**: `558395431ddcb481ecba3dd84b78b38c338cfa03` (`v1.4.0`), so the recipe is armed — a `prismic-ci --fleet` run opens a pull request per site that needs one. Repos whose installed workflow already content-matches come back `noop`, and `--fleet turso` excludes pre-launch sites from the inventory altogether, so "per site" is never the whole fleet. Read this paragraph as a fact about a moment; `isPinResolved(REUSABLE_WORKFLOW_PIN)` is the only current answer. Both directions of the refusal are held by injected-pin tests (`tests/recipes/prismic-ci.test.ts`, `tests/cli/prismic-ci-command.test.ts`) that do not depend on the shipped value, plus one tripwire — "ships either a resolved pin or a pin the recipe refuses to use" — that does.

### After every `reddoorla/.github` tag

**Verify propagation; do not assume it.** Renovate does bump this ref — 17 site repos took v1.2.0 → v1.3.0 in the weeks after v1.3.0 was tagged 2026-07-14, on the weekly `renovate/all-minor-patch` branches — but it proposed neither of the last two tags for `ci.yml`. v1.4.0 (tagged 2026-08-14) was never offered, and v1.4.1 (2026-09-01) reached the fleet only because ci.yml was swept by hand across 21 repos that day.

Two traps when checking this yourself:

- **Renovate is self-hosted here** (`.github/workflows/renovate.yml`), so it is never the hosted `app/renovate` bot: `gh search prs --author app/renovate` returns nothing, and that nothing is not evidence. Its identity has also already changed once. The workflow ran on an operator PAT and authored as `tucksravin` until `5179e3e` (2026-08-02) switched it to a `reddoor-renovate` GitHub App token; it has authored as `reddoor-renovate[bot]` ever since. The v1.2.0 → v1.3.0 window straddles that switch, so **no single author matches all 17 PRs** — search the head branch instead: `gh search prs --owner reddoorla -H renovate/all-minor-patch`.
- **`prismic-models.yml` and `ci.yml` are different callers with different histories.** `prismic-models.yml` took v1.4.0 two days after it was tagged, in all 8 repos that have the file. Only `ci.yml` skipped it. Check the caller you actually care about.

Also worth knowing before you chase a version gap: `v1.4.0...v1.4.1` changed **only** `.github/workflows/ci.yml`. A `prismic-models.yml` caller pinned at either tag resolves to identical workflow content, so an older pin there is a cosmetic inconsistency, not a stale workflow. Compare the tags before treating a version difference as a defect.

So a tag is three more steps, not one:

1. Re-resolve `REUSABLE_WORKFLOW_PIN` in `src/recipes/prismic-ci/template.ts`.
2. Release `@reddoorla/maintenance` (the recipe ships in the package).
3. `reddoor-maint prismic-ci --fleet turso` — the already-delivered gate content-compares the installed workflow, so a genuinely stale pin is corrected by a fresh PR per repo — **plus one positional run per pre-launch site**, because `--fleet turso` filters `building` and `launching` rows out of the inventory entirely.

Step 3 is the whole propagation mechanism. Skipping it leaves the fleet on whatever it installed the day it was bootstrapped.

---

## 6. When the nightly reds

[`.github/workflows/fleet-prismic-drift.yml`](../../.github/workflows/fleet-prismic-drift.yml) runs each night when the `fleet-nightly` conductor dispatches it (06:07 UTC from the Netlify clock, since P1-38), read-only. **Drift never reds it** — a site whose models diverge is a finding written to that site's `site_health` row in Turso (`prismic_models`, `prismic_models_checked_at`, `prismic_models_drift`). A red run means the fleet could not be established, which is an outage in the instrument. The step checks six conditions; four exit non-zero, two only warn.

| Gate                                      | Red? | What it means                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ----------------------------------------- | ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `⚠ N site(s) skipped (could not prepare)` | warn | a site was dropped during prep — nobody read it. It still gets a `failed` row and an `unknown` verdict; raised before the exit gate so it stays visible on red nights too.                                                                                                                                                                                                                                                                                                                         |
| CLI exit ≠ 0                              | RED  | outage. Causes, all named by the refusal line the step greps for `⛔`: a majority of repos unreadable (`failed > checked`), two repos claiming one Prismic repository, two repositories deriving one token secret, an inventory that resolved no sites, not one site actually checked, or a write-back that could not open the store at all (`⛔ --write-back was asked for and NOTHING WAS WRITTEN`).                                                                                             |
| no `FLEET_WRITE_SUMMARY` line             | RED  | the run reached neither the write-back nor any refusal, so its exit 0 is a claim about nothing. Do not read the green exit as a result.                                                                                                                                                                                                                                                                                                                                                            |
| `failed > 0`                              | warn | partial write-back miss. Visible even inside tolerance, so a tolerated flake is never invisible.                                                                                                                                                                                                                                                                                                                                                                                                   |
| `wrote == 0`                              | RED  | total write-back failure: no verdict reached Turso — check the `TURSO_DATABASE_URL` / `TURSO_AUTH_TOKEN` secrets, that the database is reachable and within its plan quota, and the per-site `SITE_MIRROR` lines in the log (a write that matched no `site_health` row counts as a failure). Every verdict this run computed is unrecorded, and the cockpit keeps yesterday's green ticks. (This is the check `fleet-smoke.yml` lacked when it stayed green through nine of eleven sites failing.) |
| `failed * 4 > total` (>25%)               | RED  | mass write failure, not a single-site flake.                                                                                                                                                                                                                                                                                                                                                                                                                                                       |

A red run files (or comments on) a single deduped tracking issue titled **"Nightly Prismic model drift sweep failing"**, and closes it on the next green run. The alert steps are `continue-on-error` so they can never turn a run red — or green.

Two mechanics in that step are load-bearing and should survive any edit: `set -o pipefail` (Actions' default `bash -e {0}` does not set it, and without it `| tee` swallows the sweep's exit status, so every outage above reads as a clean run), and `|| true` on every `grep` (under `set -e` a no-match inside a command substitution aborts the step before the diagnostics run).

**A dead cron is caught elsewhere, not here.** `collectPrismicDriftAlerts` escalates any verdict nobody has re-established — a `pass` older than 7 days, a `fail`/`unknown` older than 3 days, or an undateable `pass` — into a `prismic-stale:` attention item. So a nightly that silently stops surfaces as "the check has not run recently", never as a fleet of stale green ticks.

---

## 7. Responding to a drift alarm

Each site's `site_health` row carries `prismic_models` (`pass` / `fail` / `unknown`), `prismic_models_checked_at`, and `prismic_models_drift` (the first lines of the delta). The digest and cockpit raise one item per site:

- **`prismic-drift:`** — repo and Prismic diverge.
- **`prismic-unknown:`** — the check RAN AND COULD NOT ANSWER (unreadable checkout, dead write token, unreachable Prismic). Fix the secret or the checkout, not the model.
- **`prismic-stale:`** — nobody has re-established this verdict inside its window.

All three are `warning`, not `critical`: any item already tiers the site 🔴 on the cockpit, and `critical` is reserved for guardrails that are actively losing leads or breaking a live page.

Then:

1. **See the delta.** `reddoor-maint prismic-models <site>` — read-only, and it performs a real read, so it also proves whether the token works.
2. **Local ahead** (models in the repo that Prismic lacks, or differ) → merge a PR touching the model paths; the site's own CI pushes on merge. Never push the fleet.
3. **Remote ahead / remote-only** → the nightly pull-sync (§12) opens a `prismic-sync` PR for it. By hand: `reddoor-maint prismic-sync <site>` writes both changed and remote-only models into the working tree; `prismic-models <site> --pull` writes remote-only models only. Review the diff and open a PR. Deletion is not an option the code has.
4. **Never delete from CI**, and never reach for a fleet-wide push: `--fleet --apply` is refused with exit 2, and the refusal says why.

One sweep caveat that changes how you read a row: the fleet sweep **never fetches, pulls or resets a checkout**, so a verdict describes the commit printed beside the site (`@<sha>`), not that repo's default branch. In CI every site is cloned fresh into `RUNNER_TEMP`, so this bites locally, not nightly.

---

## 8. One absent-vs-unreadable collapse lives in shared code — verified, unfixed

Both functions below are in [`src/github/gh.ts`](../../src/github/gh.ts) and out of scope for this project; the first still changes how you read a rollout result. Verified against the source on 2026-08-13, the second re-read on 2026-12-22:

- **`secretExists` reads only _repo_ secrets.** It calls `gh api repos/<repo>/actions/secrets?per_page=100` and name-matches the list. Org secrets visible to the repo live behind a different endpoint (`.../actions/organization-secrets`) and are never consulted, so **an org secret with repo visibility reads as absent**. Concretely: `prismic-ci` would refuse such a site with "`<repo>` has no `PRISMIC_WRITE_TOKEN` Actions secret" while the workflow would have run fine. Today `prismic-ci` is the only live caller — `self-updating` stopped planting a per-repo Renovate PAT secret when Renovate moved to the GitHub App, whose credentials are org-level with all-repos visibility, i.e. exactly the shape this function cannot see.
- **`fileContentsOnBranch` now collapses only on a 404.** It returns `null` only when `gh` fails with `HTTP 404` and throws on any other non-zero exit (`src/github/gh.ts:650-669`), so a 401 or 403, a rate limit or a network error no longer reads as "file absent". GitHub also answers `HTTP 404` for a private repo the token cannot see and for a branch that does not exist, so those two still read as absent.

When `secretExists` is fixed, fix it in `gh.ts` with the discrimination rule this project used everywhere else: only the signal that genuinely means non-existence may take the absent branch.

---

## 9. The capability guard is a tripwire, not a security boundary

`src/prismic/models/` is covered by a module-wide, AST-based capability guard — it lives in [`tests/prismic/models/index.test.ts`](../../tests/prismic/models/index.test.ts) and runs under `pnpm test` (not `pnpm build`). It parses every file in the directory, recursively, and allow-lists the modules each may name, the bindings each may take off them, the free identifiers each may reference, the one request method the module may write (`POST`, in `remote.ts`), and the four filesystem-mutating call sites — with their arguments — in `write.ts`. It exists because the no-delete guard failed four times before it, each fix closing exactly the channel the previous one missed.

**It caught 31 of its author's 31 attacks. It then took 144 from a red team, caught 90, and 19 escapes were confirmed by independent verifiers.** Four root causes of those 19 were fixed (the method axis, the file-wide declared-name set, the `spawn` spelling sentinel, and the ungoverned arguments of granted verbs), each re-proven by mutation with the shape that motivated it. What remains open is not a to-do list — several classes are **structurally unclosable by any identifier allow-list**. The guard's own header is the authority; reproduced:

1. **Injected capabilities.** A capability handed in as a parameter names no module. Measured: an inline-typed spawner, aliased before its call, passed the guard 14/14 green. Narrowing `writeModelFile` to a `FormatModelFile` (rather than an arbitrary-argv `SpawnFn`) shrank the class by one large member; it did not close it, and source-local analysis cannot.
2. **`.constructor` and reflection.** `Object.constructor` is `Function`, so arbitrary code is one property access off any value the module holds. The rule against it is the file's one deny-list, on the word `constructor`. Measured: `x["cons" + "tructor"]` passed 14/14 green. `Object.getOwnPropertyNames` and `Object.getPrototypeOf(x).constructor` reach the same place.
3. **Shadowing inside the function that shadows.** Free identifiers now resolve per scope, so one parameter named `fetch` no longer unlocks a whole file — but inside that function the parameter still hides the global, and the guard cannot see what the caller passed.
4. **What the pinned arguments do not say.** The four mutating call sites are pinned by spelling; nothing constrains the values that flow into them.
5. **Runtime.** Everything is static. Nothing constrains what an injected `fetch` or `format` actually does at run time.
6. **Out of scope entirely.** It reads `src/prismic/models/` and nothing else — including the test file itself, which could be edited to assert nothing. The exact-file-list and count pins are the only defence there, and they defend against accident, not intent.

State it the way the header does: **it catches the delete a colleague adds because it was the obvious next line. It does not stop an author who is trying to get one past it** — the module legitimately holds `fetch`, a write token, `writeFile` and `rename`, and JavaScript hands every value a route to `Function`. Do not cite it as a guarantee that no delete can occur; every previous version of this guard was trusted past what it proved.

One consequence for ordinary work: the mutating-call-site pin is the strictest rule in the file and **will red on an honest rename of a local in `write.ts`**. That was measured, not discovered later. The fix is one line in the expected list — plus the review that implies.

---

## 10. Two traps worth knowing before you touch the comparison

- **The `""` → `null` trap.** `canon` drops empty strings as well as `null`/`undefined`, because Prismic coerces `""` to `null` on ingest (proven by a round-trip on `the-pinnacle`: sent `height: ""`, read back `height: null`). If a future change makes `canon` keep `""`, hedloc-shaped sites alarm forever on a divergence that does not exist — a push sends `""`, Prismic stores `null`, the next scan diffs again. `tests/prismic/models/canon.test.ts` is the guard. The same rule drops `imageUrl` at any depth: Prismic owns the slice preview screenshot, so its value is meaningless for comparison.
- **Prettier on generated JSON.** Pulled-down models are formatted by the _target repo's own_ prettier, resolved by absolute path at `<repo>/node_modules/.bin/prettier` (via `realpath`, so a dangling shim reads as absent). Never `pnpm exec` in a client repo — that runs a full `pnpm install` in it first, materialising `node_modules/` as a side effect of a read-shaped command. Formatting is best-effort: `--pull` marks each unformatted file `(unformatted)` and prints `⚠ could not prettier-format written files (prettier unavailable?) — verify CI formatting`. A PR that reds on `prettier --check` for a model file means that step did not run — look for that flag in the command output.

---

## 11. Slice Machine, the Type Builder, and the `prismic` CLI

Slice Machine is deprecated (npm, 2.21.6 on 2026-09-18), replaced by the Type Builder and the `prismic` CLI. The fleet is moving off it per [`docs/prismic-migration-plan-2026-10.md`](../prismic-migration-plan-2026-10.md); the operator's decisions are Operator decisions 57 in `docs/BACKLOG.md`. Until a site's own rollout PR lands it may still carry Slice Machine; both config filenames are read, in that order, so a half-migrated repo does not go dark.

**A migrated site** carries `prismic.config.json`, the `prismic` CLI as a dev dependency, `pnpm prismic:gen` (types at the project root, the slice index at `src/lib/slices/index.ts`), a `prismic-codegen` CI job that fails on stale generated files, and `src/lib/security/cms-framing.ts` so the Type Builder may frame `/slice-simulator`. reddoor-website (#235) and the two starters (reddoor-starter#166, reddoor-starter-blux#38) are the references.

**Models are still delivered by this pipeline (§1), never by `prismic push`.** `prismic push` and `prismic pull` both delete to match: push refuses a remote delete only without `--force`, and pull `rm -r`s a local slice directory, component code included.

**Never run `prismic init` in a site repo.** It is a destructive config rewrite, not an idempotent setup step: it `rm -r`s any local slice directory absent from the remote, rewrites `package.json` and the lockfile, AST-edits `vite.config.ts`, and makes remote writes to the live Prismic repository even under `--no-setup`. A site migrates by hand-writing `prismic.config.json`, as the reference PRs do.

**The one sanctioned use: connecting a new Prismic repository, from a throwaway starter clone.** A newly created repository keeps Settings → API & Security closed, so §3's write token cannot be minted, until the dashboard's "connect via CLI" onboarding step is done, and `prismic init` is what does it (found 2026-12-10 in P1-145; no runbook mentioned the gate before). The operator runs it, logged in to his own Prismic account with `PRISMIC_TOKEN` unset in the shell (with it set, `init` acts as whoever that token belongs to, and only a failed check stops it), in a fresh clone of the starter that is deleted afterwards, never in the site's repo:

```bash
cd "$(mktemp -d)" && git clone --depth 1 https://github.com/reddoorla/reddoor-starter s && cd s
npx prismic@1.32.1 init --repo <repository> --no-setup
```

Why that is safe, read from the CLI's 1.32.1 package (`dist/index.mjs` and `dist/adapters-*.mjs`) on 2026-12-10, for an existing repository named with `--repo` and a clone that carries `prismic.config.json` (the starter does):

- **No model is pushed or deleted in Prismic.** `init` never calls the model push. It reads the remote models and writes model files only locally, and here not at all: with a config already present and local models that differ from the new repository's empty remote, it changes no model file and prints `prismic push --force` / `prismic pull --force` hints. Ignore both.
- **No repository is created, and no guest account.** Both happen only without `--repo`. A session already logged in as a guest, or as anyone without access, fails with a "not found" error for the repository; run `prismic login` as the operator and retry.
- **Its writes to Prismic are four, each only when not already so:**
  1. the repository's framework is set to SvelteKit, which also turns on the Type Builder, with no toggle back (operator decision D1 already has it on);
  2. the slice simulator URL is set to `http://localhost:5173/slice-simulator`, only if none is set;
  3. a preview named "Development", `http://localhost:5173` with resolver `/api/preview`, is added, only if the repository has no preview yet;
  4. the onboarding step `connectPrismic` is marked done, which is what opens API & Security.

  None touches a model or a document. Writes 2 and 3 come from the framework adapter's `initProject`, which runs even under `--no-setup`; the first reading of the source on 2026-12-10 missed them. Replace or remove them in the dashboard when the site's real preview is set up. If `init` exits with an error, API & Security stays closed: writes 2 and 3, and write 1 while the Type Builder is off, run first, and a failure in any of them stops `init` before write 4 (with the Type Builder already on, a failed write 1 only warns, and the framework stays unset). Fix the cause and run it again; each write is skipped once done, so a rerun is safe. A failure of write 4 itself is swallowed, so if `init` finishes cleanly and API & Security is still closed, that write is where to look.

- **The starter writes do not run.** A second set of writes (it deletes any "Starter Preview" preview, adds its own, sets the simulator and marks another onboarding step) runs only when Prismic reports the repository as created from one of its starters. A repository created blank in the dashboard is expected not to be one; the source cannot show what Prismic reports, so create the repository blank.
- **Every effect on files is local**: to a clone that is thrown away, plus the CLI's own login in `~/.prismic`. In this setup most of the ban's list does not even happen: with a config present `init` does no framework scaffolding (`package.json` and `vite.config.ts` are left alone), skips the model files (so no slice directory is removed), and with `--no-setup` installs nothing. What it does change is `prismic.config.json`'s `repositoryName`, the slice index files and `prismicio-types.d.ts`.

The version is pinned because this reading is of 1.32.1. Before using a newer one, read its `init` again: if it pushes or deletes a model, this use is no longer sanctioned.

**The Type Builder is on, and the repo stays authoritative** (operator decision D1, 2026-10-01). An edit made in the Type Builder lands in Prismic first; it reaches the repo as a PR (the pilot did this by hand as reddoor-website#238; since 2026-10-04 the nightly pull-sync in §12 opens that PR). Switching a repository to the Type Builder has no toggle back, and Slice Machine stays offered afterwards, so a site whose Slice Machine packages are not yet removed can still be pushed to from it; the drift check is the guard.

**Generated files, run by an agent.** The CLI refuses without `--task-id` and `--user-intent` when it detects an agent (analytics only), and `pnpm prismic:gen` cannot pass them to both commands, so an agent runs `pnpm exec prismic task-id` once and then each `gen` command with both flags. Actions is not detected as an agent.

---

## 12. The nightly pull-sync (D1)

[`.github/workflows/fleet-prismic-sync.yml`](../../.github/workflows/fleet-prismic-sync.yml) runs each night right after the drift sweep: the `fleet-nightly` conductor dispatches it once drift's run completes or its 20-minute wait runs out (since P1-39, 2026-10-11; a drift run no longer starts it). It also runs on demand. It is how a Type Builder edit reaches the repo (operator decision D1 (a), 2026-10-01). It runs as three jobs, so that no site's own code ever runs in a job that holds a credential (operator decision 72, answered (a) on 2026-10-05). For each site the drift sweep covers (`--fleet turso`):

1. **fetch** (`prismic-sync --stage fetch`; the Prismic tokens and a **read-only** `reddoor-renovate` App token; runs no site code) clones the site fresh, compares the default branch with Prismic, and writes Prismic's copy of each **changed** model over the file the repo already holds (`refreshChangedModel`) and each **remote-only** model to a new file (`writeModelFile`, as `--pull` does). No process may start during those writes. It records a plan, and for each site with a change a tarball of the tree without `.git`.
2. **build** (one leg per site; no token, no secret, `permissions: {}`) runs [`scripts/prismic-sync-build.mjs`](../../scripts/prismic-sync-build.mjs) inside `docker run --rm`, in a `node:24-bookworm` image pinned by digest. It installs the site's dependencies with `--frozen-lockfile --ignore-scripts --ignore-pnpmfile`, formats the written models with the site's own prettier, and on a migrated site (`prismic.config.json`) runs the site's own `prismic gen types` and `prismic gen slice-index`. It copies out only the files the plan names, as regular files. The leg holds only its own site's tree. Before the upload, a host step deletes anything the container left in the output that is not a plain file or a directory: upload-artifact follows a link and would upload its target from the host.
3. **publish** (`prismic-sync --stage publish --open-prs`; the App token with `contents` and `pull-requests` write; runs no site code) builds each commit itself, from the default branch's tree with exactly the named files written over it, in a private index, with nothing checked out. It takes a formatted model only when it still parses to exactly Prismic's content, and otherwise commits Prismic's own bytes and flags the PR as unformatted. It commits to the fixed branch `prismic-sync`, then opens one PR against the default branch or updates the one already open.

Publish runs only when the fetch and every build leg succeeded. A leg that fails for its site's own reasons (an outdated lockfile, a failing codegen) still succeeds as a job and says so in its output, so one broken site never stops the others, and publish reports it as `failed`.

**Never** a write to Prismic, a delete, a force-push or a merge. A model only the repo holds is named in the PR body and left alone. A refused model (another model's file at the derived path, a file edited since it was read, an id mismatch) means nothing is committed for that site and the run goes red with a `failed` line naming it.

**Read the direction before merging.** A difference means either "Prismic was edited" (merge) or "the repo is ahead, because its last apply failed or has not run" (close: merging reverts the repo's change). The body lists each changed model with the drift report's `describeDiff` lines, which are written from the repo's side: `+` is in the repo only, `-` in Prismic only. The PR is never auto-merged.

**One branch, one PR, no force-push.** Each night the branch is rebuilt from the default branch as it is then plus Prismic as it is then, and pushed as a new commit whose parents are the old branch head and (when it moved) the default branch head. Its tree is exactly tonight's result, so a model that went back in sync drops out of the diff without rewriting history. When nothing differs, an open sync PR is closed with a comment; the branch stays (the proxy and the contract both keep deletes manual).

**Two limits worth knowing.** A pure field reorder is invisible to it (§2). A site that still runs Slice Machine gets a PR whose body says its generated types were **not** regenerated, because the sync will not run Slice Machine; regenerate them on the branch before merging. Once anyone but the sync has committed to `prismic-sync`, the nightly leaves the branch alone (`held`) rather than rebuild over that commit; merge or close the PR and remove the branch to resume. When no sync PR is open, the `held` line says the branch outlived its PR and should be deleted. A `held` or `declined` site leaves the run green but raises a warning on it. GitHub's "Update branch" does not hold the branch, in either form. A merge of the default branch whose tree is git's own clean merge of its two parents counts as the sync's; a merge that resolved a conflict by hand, or folded in an edit, still holds. "Update with rebase" counts as the sync's when each rewritten commit is still authored by the sync, committed by GitHub, not a merge, and touches only model and generated files. A PR closed unmerged is not reopened while Prismic offers the same model content (`declined`), and nothing is pushed to its branch. The decline is keyed on a hash of the written model files that the PR body carries, so a commit to the default branch does not reopen it; a different Prismic edit opens a new one. To undo a mistaken close, reopen the PR. A PR the sync closes itself has that key removed first, so its close is never read as a decline.

**What the site's own code can reach.** Installing a site and running its prettier and `prismic` CLI executes that site's dependencies, and they can read anything their own user can: removing a secret from their environment does not hide it, because `/proc/<pid>/environ` of the process that started them still holds it (round 3 of #1143). So they run only in the build job, which holds no token and no secret, inside a container that sees its own tree, the read-only runner and its output directory, and nothing it leaves running outlives the container. No job restores or saves a cache, so nothing a site writes there can reach a job with a token. Publish treats everything the build hands it as untrusted: only the named paths, only regular files, each model checked against Prismic's. In the fetch and publish jobs, git gets the App token per command (never in `.git/config`) and only for `clone`, `ls-remote`, `fetch` and `push`, reads no global or system config, and never runs a hook or an fsmonitor.

**By hand**: `reddoor-maint prismic-sync <site>` writes Prismic's models into one working tree and nothing else. `reddoor-maint prismic-sync --fleet turso --workdir <dir>`, with no `--stage`, is the fetch stage alone as a dry run. It runs no site code and reports what each PR would hold, pushing nothing; it refuses `--open-prs`. Dispatching the workflow from any branch other than `main` runs all three jobs as a dry run: publish reports `would-open`, and only `main` passes `--open-prs`.

**Any failed site reds the run.** Unlike the drift sweep, which tolerates a minority of unreadable sites, a sync that could not run for a site means a Type Builder edit is not reaching its repo, and the `failed` line names why. Archived repos are skipped up front (`skipped`), and `held` and `declined` are not failures.

A red run files **"Nightly Prismic pull-sync failing"** and closes it on the next green run.
