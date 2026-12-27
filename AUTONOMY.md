# Autonomy contract

How the AI agent (Claude) operates on this repo and the Reddoor fleet with
reduced human intervention. The goal is to drive well-specified milestones
PR-by-PR to green **without per-step approval**, while keeping every
unattended action either reversible or caught by a gate before it can do harm.

This is a **behavioral contract**, not a security boundary. The
`.claude/settings.json` allowlist (see "Permissions" below) reduces prompt noise
and declares intent; it is not a sandbox. The binding controls are (a) the agent
following this contract, (b) CI being required on `main`, and (c) the one
irreversible action — publishing to npm — happening only via a human-merged
release PR + the OIDC release workflow, never an ad-hoc command.

## The model: autonomy scales with reversibility, not permissions

A bad merge to `main` is `git revert`. A bad **`npm publish`** propagates to the
whole fleet (~12 → 200 sites consume `@reddoorla/maintenance` via Renovate) and
cannot be cleanly unpublished. That single chokepoint — changeset → version PR →
**human-merged** release → OIDC publish — is most of the safety. Everything
upstream of it is reversible, so it can move fast.

## Blast-radius tiers

### 🟢 GREEN — fully autonomous, no prompt

Local + reversible-remote. The agent does these freely:

- Edits, branches, commits, push to **feature** branches, PR **create**.
- **Merge of any non-release PR** that is CI-green and adversarial-review-clean
  (see Merge authority).
- Reads of Turso / GitHub / the fleet; running audits, builds, tests, lint,
  typecheck, `changeset` (authoring, not publishing), the review workflows.
- **Prismic model push via CI on a merged PR** — a model change rides a normal
  PR: the check posts the delta as a PR comment, the PR is merged under Merge
  authority below, and the site's own workflow pushes on `push: main`. The
  review gate has already happened by then. The push is `--apply` in that one
  workflow, it creates and updates but never deletes, and a model present only
  in Prismic is reported rather than touched. Pulling one of those down
  (`prismic-models <site> --pull`) is green for the same reason it is safe: it
  writes into a working tree, never to Prismic, and lands as a reviewed PR.

### 🟡 YELLOW — autonomous behind a stronger gate, logged + reversible

- Turso **writes** (idempotent, restorable from the nightly backup) from the audit
  pipeline.
- Behavior-changing `feat` merges — allowed unattended **only** when CI is green
  AND a 3-lens adversarial review is clean (from round 3, a clean
  fix-scoped round closes it: `CLAUDE.md`'s review-rounds rules). Logged in the journal so the arc is
  reviewable after the fact.

### 🔴 RED — never autonomous (human checkpoint, every time)

- `npm publish` / `pnpm publish` / `changeset publish`, and **merging a
  `chore(release): version packages` PR** (that is what triggers the publish).
- Production deploys (client Netlify sites; the agent touches them via PRs, never
  direct deploys).
- **Promoting a site: merging `staging` → `main` in a site repo.** That merge is
  the production deploy. A worker opens the promotion PR and never merges it
  ([`docs/runbooks/staging-flow.md`](docs/runbooks/staging-flow.md); the
  operator, 2026-10-12, Operator decisions 113).
- Secrets (`gh secret set`), branch-protection / org / billing changes —
  including **minting or rotating any Prismic write token**: the central
  `PRISMIC_TOKEN_<PRISMIC REPOSITORY NAME>` secrets and each site's own
  `PRISMIC_WRITE_TOKEN`. Named here because the derivation invites a
  hand-written list and several do not match their repo's directory
  name; the agent may print the checklist
  (`prismic-models --fleet turso --tokens`, read-only) and never mint from it.
  See [`docs/runbooks/prismic-model-delivery.md`](docs/runbooks/prismic-model-delivery.md).
- **Prismic model deletes** — always. A model delete destroys published content's
  schema and is not `git revert`-able. The `prismic-models` code has no delete
  path, and a test over `src/prismic/models/` catches one added by accident; it
  is a tripwire, not a guarantee. Deleting a model is a human action in the
  Prismic dashboard.
- **Fleet-wide mutations** — any operation that changes more than one client repo
  in one go (a codemod, a `sync-configs` sweep) lands as **per-repo PRs for
  review**, never an unattended mass push. **Any fleet-wide model push outside
  CI** is the same rule aimed at Prismic, where the mutation lands in a client's
  live content model instead of in a revertable commit: `prismic-models --fleet`
  is read-only by construction (`--fleet --apply` is refused, exit 2), each
  site's models are pushed only by that site's own workflow on merge to `main`,
  and the rollout of that workflow (`prismic-ci --fleet`) lands as per-repo PRs
  like everything else here.
- History rewrites (force-push, `reset --hard` on shared branches), deletes of
  data the agent did not create.

## Merge authority (current policy: "everything but releases")

The agent may **auto-merge any PR** once it is CI-green and adversarial-review
clean — including behavior-changing `feat`s — **except**:

- `chore(release): version packages` / any release PR → **always human**.
- A promotion PR (`staging` → `main` in a site repo) → **always human**.
- Any PR that itself performs a RED action → **always human**.

A third path exists: the operator may tell a session to **land with a
reviewed finding still open**, on his word, once the PR has reached the
review-round stop in `CLAUDE.md` → "Worker sessions ask a blocking question
once, with all its context" (five dirty rounds since 2026-10-12; two before
that). It has happened at least 8 times; the PR body names the open finding
and his decision (the operator, 2026-10-06, answering the two-touch review).

That stop has one exception since 2026-11-10 (the operator, the "narrow
rule"). At the fifth dirty round, when the worker's own pick is another
round, it runs one more round without asking, and asks only if that round is
dirty too. It does this only when the sixth round looks at the round-five fix
alone, and that fix changes no behaviour and drops no scope. In every other
case it asks, as now. A 🟡 PR does not land after an unasked sixth round; it
waits for him. Every unasked round is recorded in the PR body and the
journal.

Land with `node scripts/land-prs.mjs`, which picks squash, merge or rebase per
the base branch's rules (GitHub deletes the head branch; the cloud proxy
refuses branch deletes), and append a journal entry. Patch/`fix` PRs need
no separate sign-off; `feat`s get the 3-lens review before merge.

## Stop conditions — pause regardless of permissions

The agent stops and asks when it hits:

1. A genuine **product / direction / design fork** (what a feature _is_, which
   milestone matters) — these are not the agent's to decide.
2. Any **RED** action.
3. **CI failing > 2 times** on the same change without a clear fix — stop
   thrashing, report, and ask.
4. Anything that **deletes data or rewrites history**.
5. **Scope creep** beyond the agreed milestone — finish the scope, don't expand
   it unprompted.
6. A finding that contradicts how something was described (surface it, don't
   "fix" past it).

## The working loop

Every change follows the same loop, which is what makes broad merge authority
safe:

1. **TDD** — red test first, watch it fail, minimal green, refactor.
2. **Adversarial review** — fresh subagents/workflow review the diff across
   distinct lenses; **every real finding is folded in before merge**, except
   that a round whose findings are all minors adds them to the area's rolling
   `<area>: minors` issue instead,
   and a `decision` goes to the PR body or, when it is an open choice, to the
   operator, or to an issue for a content case no live page has
   (`CLAUDE.md` → "Worker sessions ask a blocking question once, with all its
   context") (this loop has caught a Ctrl-C regression, a stale-`dist` hole, and a misleading-error
   gap in recent work).
3. **Small, single-purpose PRs** — one concern each, so any one is revertable
   without unwinding the arc.
4. **Journal** — write what + why as a new file in [`docs/journal/`](docs/journal/)
   so the whole run is reviewable fast.

## Permissions & sandbox

`.claude/settings.json` (tracked and reviewed since #788) encodes these tiers as
allow / ask / deny rules: GREEN commands are `allow`ed (a broad `Bash(*)`, so
command _shape_ — e.g. `&&`-chains — never reintroduces prompts); RED commands
are in `ask` (publish / release / deploy / secrets — forces a prompt, so they
pause for a human while the operator is away) or `deny` (force-push,
`reset --hard`, `rm -rf`, credential reads — blocked).

On the laptop, the OS-level **sandbox is enabled** (`sandbox.enabled: true`, macOS Seatbelt;
enabled purely via settings — the `/sandbox` panel is a terminal TUI the VS Code
extension doesn't render, and isn't required). Sandboxed commands get filesystem
access limited to the project + caches (`~/Library/pnpm`,
`~/Library/Caches/ms-playwright`, `~/.npm`) and network limited to an allowlist
(github, npm, googleapis, resend).

**What it actually contains (the honest scope):** the primary supply-chain vector
— **`pnpm install` / `pnpm add`**, i.e. dependency **postinstall scripts** — runs
sandboxed, so an auto-merged Renovate dependency's install hooks can't read
`~/.ssh` / `~/.aws`, escape the workdir, or phone home off-allowlist. That's the
threat that matters for a Renovate-auto-merge fleet. The rest of the dev loop is in
`excludedCommands` (runs **unsandboxed**), because Seatbelt is incompatible with it:

- **`gh`, `git`** — Go-TLS fails under Seatbelt (`gh`), and the sandbox denies
  `.git/config` writes (breaks `git push -u`).
- **`pnpm test` / `build` / `exec`, `node`, `npx`** — the test suite binds a
  localhost port (`findFreePort` → `listen` EPERM under Seatbelt) and writes to
  `/tmp`; neither is allowlistable. These run our own trusted code, so unsandboxing
  them is acceptable (the supply-chain risk is the _install_, not our tests).
- **Audits** run with the Bash `dangerouslyDisableSandbox` flag — they fetch
  arbitrary deployed client domains (a tight egress allowlist would block them or
  corrupt scores). A read-only public fetch, so low-risk.

Limits (from the docs, not hedging): so the sandbox is really **install-time
containment**, not full subprocess isolation; dependency code that runs at
_test/build_ time (not just install) is not contained. The proxy also filters by
hostname without TLS inspection (a broad allow like `github.com` is
domain-frontable), and `Bash(*)` lets the agent self-escape via
`dangerouslyDisableSandbox`. For a true hard wall — full isolation of all
dependency execution and the agent itself — run the whole agent in a dev
container / VM (the docs' own recommendation for unattended runs).
