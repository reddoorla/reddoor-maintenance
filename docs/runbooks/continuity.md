# Runbook — keeping the fleet alive for a week without the operator

For a Reddoor colleague with access to this repo and the operator's machine, and no other
context. Tucker is unreachable for a week. This page says **what to watch, what to leave
alone, and what to do when something breaks** — in that order.

The short version: almost everything here is designed to fail loudly and safely. The only
client-facing email that goes out without a human approving it is a Maintenance report with
nothing wrong, on its due date (section 2). The one failure that costs something
irreversible is a lead that cannot be placed — section 3.

---

## Before you start

**Three checkouts cannot take a push.** `reddoor-mailer` and `the-pointe` are archived on
GitHub; `rfp-analyze` has no `origin`. An archived repo is invisible from inside its clone —
`git remote -v`, `git ls-remote` and `git fetch` all behave normally and only the push fails,
after every commit already exists. Ask the script, don't discover it at push time:

```sh
scripts/fleet-repos.sh --skipped    # what to leave alone, and why
scripts/fleet-repos.sh --pushable   # names to iterate
```

The script enumerates the **disk** and maps by **remote**, not by directory name: the checkout
`welcome-to-the-flower-court` is `tucksravin/invitations`, and a fourth archived repo
(`reddoorla/the-tower`) has no local clone, so `--skipped` will never list it. Do not unarchive
anything to finish a sweep — that is the operator's decision. (`CLAUDE.md` §"Before a fleet
sweep", `scripts/fleet-repos.sh`.)

**Two rules that matter even for one visit** (`CLAUDE.md` §"Concurrent sessions"):

- **Never commit from the main checkout.** Move to your own worktree first
  (`git worktree add …`). A concurrent session has clobbered the main checkout's HEAD before.
- **Claim a signal before triaging it.** Red nightlies and cockpit alarms are visible to every
  session. Find the auto-filed tracking issue (section 1 names them) and comment your claim
  before starting. A run that never started files no issue — absence of a tracking issue is not
  absence of a failure.

**Stopping an agent.** In the VS Code extension — the operator's surface — click the agent
count under the prompt box and stop agents from the agent map. The documented terminal chord
`Ctrl+X Ctrl+K` does **nothing** in the extension, in either Ctrl or Cmd form (verified
2026-09-14). In the terminal CLI, `/tasks` enumerates running background agents and `x` stops
one (not resumable); from inside a session the `TaskStop` tool stops one by id and leaves it
resumable. (`docs/meta-week/13-research.md` §"Stop a whole fan-out" for the documented paths.)

**`.claude/` version control is already settled** — decision A9, yes, shipped in
[#788](https://github.com/reddoorla/reddoor-maintenance/pull/788) (`.gitignore:14–24` now
re-includes the directory and tracks `settings.json`, `workflows/`, `rules/`, `hooks/`, `agents/`).
Nothing to re-argue.

---

## 1. What runs unattended, and what its failure looks like

Sixteen workflows run unattended, all in `.github/workflows/`, all in this repo — it is the
central scheduler for the whole fleet. Times are UTC. All but
`fleet-daily` also have a `workflow_dispatch`, so you can re-run them by hand from the Actions tab.

Since P1-38 (2026-10-08) the fleet nightlies have no cron of their own: GitHub's `schedule`
started them 5–9 h late. Two Netlify scheduled functions in this repo's dashboard fire them with
the dashboard's `GH_TOKEN` (or a GitHub App, below). `nightly-clock` (`7 6 * * *`) dispatches `fleet-nightly`, which runs
the rows marked "conducted" in that order, each after the last finishes, and ends with
`daily-reports` in `mode=draft`. `nightly-send-clock` (`7 16 * * *`) dispatches `daily-reports` in
`mode=send`. If the Netlify site, its functions or `GH_TOKEN` stop working, the two GitHub crons
marked "fallback" still run, late, and their runs fail with `clock-missed` / `send-clock-missed`
so the tracking issue says so.

Three alarms email the operator sooner than that. A clock whose dispatch is refused emails the
error itself. After its dispatch, `nightly-clock` asks GitHub when
`GH_TOKEN` expires, and emails every night from 14 days out until it is replaced. `nightly-clock-watch`
(`37 6,7,16,17 * * *`, 30 and 90 minutes after each clock) reads this public repo's run list with no
token at all and emails when a clock started nothing. It is a Netlify function too, so if Netlify
itself or Resend is down only the two fallback crons notice. The clocks dispatch with `GH_TOKEN`, or, when
`CLOCK_APP_ID` and `CLOCK_APP_KEY` are both set on the Netlify site, with a GitHub App's one-hour
token, which leaves nothing to renew. Only one of the pair stops both clocks.

| cron                                                       | workflow                  | what it does                                                                                                                                                                                                                                                                                                    | tracking issue it files on failure                                                                                                                                                                                                                                      |
| ---------------------------------------------------------- | ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `17 2 * * *` fallback; Netlify `nightly-clock` 06:07       | `fleet-nightly`           | Dispatches the conducted rows below in order, each after the last finishes; skips any it already dispatched on `main` this night (since the last 06:07Z)                                                                                                                                                        | "Nightly conductor failing" (a failed dispatch, or `clock-missed`: no clock run that night, so the fallback did its work; or no clock run and no conducted pass the night before, which the next fallback names; `clock-check-failed` when the check could not be made) |
| conducted                                                  | `fleet-db-backup`         | Dumps Turso, rehearses the restore, decrypts and re-verifies the `.gpg` it uploads, then checks plan-quota headroom                                                                                                                                                                                             | "Nightly Turso backup failing"; the quota job files "Turso plan quota needs attention" separately                                                                                                                                                                       |
| conducted                                                  | `fleet-prismic-drift`     | Read-only: does each repo's content model still match the models registered in its Prismic repository                                                                                                                                                                                                           | "Nightly Prismic model drift sweep failing"                                                                                                                                                                                                                             |
| conducted                                                  | `fleet-prismic-sync`      | Opens or updates one `prismic-sync` PR in each site repo whose models differ from Prismic, so a Type Builder edit reaches the repo; never merges, never writes to Prismic (since P1-39 the conductor dispatches it, not a drift run)                                                                            | "Nightly Prismic pull-sync failing"                                                                                                                                                                                                                                     |
| conducted                                                  | `fleet-security`          | Vuln counts + dependency drift per site → store; dispatches Renovate; org-wide protection-coverage audit                                                                                                                                                                                                        | "Nightly fleet security audit failing"; the coverage audit files "Fleet protection coverage gap"                                                                                                                                                                        |
| conducted                                                  | `fleet-lighthouse`        | Lighthouse + domain + browser + Netlify-deploy + function-health against each site's **deployed** URL (no checkout); then each domain's registration expiry, from the registry (RDAP)                                                                                                                           | "Nightly fleet audit failing"                                                                                                                                                                                                                                           |
| conducted                                                  | `fleet-smoke`             | Clones each active site and runs that site's own `pnpm test:smoke`                                                                                                                                                                                                                                              | "Nightly fleet smoke failing"                                                                                                                                                                                                                                           |
| conducted                                                  | `fleet-form-e2e`          | Playwright drives each deployed `/contact` form with the `testMode` marker (reaches no real inbox, DB or webhook)                                                                                                                                                                                               | "Nightly fleet form-e2e failing"                                                                                                                                                                                                                                        |
| conducted, last (`mode=draft`)                             | `daily-reports`           | Drafts due reports and emails the operator digest                                                                                                                                                                                                                                                               | "Daily reports run failing (draft)"                                                                                                                                                                                                                                     |
| Netlify `nightly-send-clock` 16:07; `23 13 * * *` fallback | `daily-reports`           | `mode=send`: sends **approved** reports, and clean Maintenance ones (section 2). The fallback sends only after 16:37 and only if no send succeeded that day                                                                                                                                                     | "Daily reports run failing (send)"; a late fallback send says `send-clock-missed`                                                                                                                                                                                       |
| after every `fleet-nightly` run                            | `fleet-daily`             | Writes the night's `fleet_daily` row, the history behind the cockpit's trends (nothing when that run had nothing to dispatch). No `workflow_dispatch`: re-run its last run instead                                                                                                                              | none                                                                                                                                                                                                                                                                    |
| `30 14 * * *`                                              | `release-health`          | npm `latest` vs `main`'s version, **and** the release workflow's own redness                                                                                                                                                                                                                                    | "npm registry is behind main" / "Release workflow is failing on main"; the check itself failing or hanging files "Daily release-health check failing"                                                                                                                   |
| `23 7 * * 0`                                               | `fleet-config-drift`      | Read-only, weekly: `sync-configs --fleet turso --dry` behind a positive control; lists each repo whose shared configs differ from the templates                                                                                                                                                                 | "Weekly config drift sweep failing"; drift itself files "Fleet config drift"                                                                                                                                                                                            |
| `23 5 * * 1`                                               | `fleet-a11y`              | Weekly, Sunday night PT: clones each fleet site (`--fleet turso`), installs it, and runs its accessibility gate; writes the counts, the skipped routes (`a11y_routes_skipped`, #910) and `a11y_checked_at` (P1-78c). The cockpit reads a run as fresh for 8 days, so GitHub's 5–9 h `schedule` slip is absorbed | "Weekly fleet a11y failing"                                                                                                                                                                                                                                             |
| `0 11 * * 1`                                               | `time-travel`             | Runs the whole test suite on a clock shifted forward, to catch tests that secretly depend on "today"                                                                                                                                                                                                            | "Time-travel suite failing"; a failure or hang before the suite (install, browser install) files "Time-travel run failing outside the suite"                                                                                                                            |
| `47 */6 * * *`                                             | `forms-deadletter-replay` | Replays the form dead-letter queue back through the normal ingest pipeline (section 3.1)                                                                                                                                                                                                                        | "Form dead-letter replay failing"                                                                                                                                                                                                                                       |
| `0 */12 * * *`                                             | `renovate`                | Dependency PR creation **and merge** — platform auto-merge is off fleet-wide, so Renovate merges from inside the run                                                                                                                                                                                            | none                                                                                                                                                                                                                                                                    |

Event-driven, not scheduled: `ci` (push + every PR), `release` (push to `main`),
`report-rerender` (dispatch only), and `site-retest` (dispatch only: one site's re-test
from the cockpit's Re-test button or `gh workflow run site-retest.yml -f site=<slug>`), and
`spot-check` (dispatch only: every page of the launched sites, or of the sites named, looked at
the way a person would, `gh workflow run spot-check.yml -f sites=all`).

`pm-pass-watch`, the missed-PM-pass alarm, moved to `reddoorla/reddoor-workspace` at the
2026-10-20 cutover, with the PM loop it watches.

**Where a failure shows up.** Three places, in rough order of reliability:

1. **A GitHub issue in this repo.** Every red nightly above files or reopens one deduped issue,
   identified by its exact title, and auto-closes it on the next green run. This is the durable
   signal — the `if: failure()` step is `continue-on-error`, so the alert machinery can never
   turn a green run red. Start here: `gh issue list --repo reddoorla/reddoor-maintenance`.
2. **A best-effort GitHub email to the last pusher.** That is you only if you pushed last. Do
   not rely on it (`.github/workflows/fleet-lighthouse.yml:237`).
3. **The daily digest email** from the `daily-reports` `mode=draft` run, the conductor's last dispatch. It goes to
   `OPERATOR_EMAIL` (a GitHub Actions repo variable), falling back to `tucker@reddoorla.com` —
   deliberately the operator's monitored personal inbox, **never** `info@reddoorla.com`, which
   is the client-facing shared inbox (`src/util/operator.ts:1–27`). If the operator's inbox is
   unread for a week, this channel is dark; the issues in (1) are not.

**The cockpit.** The dashboard served by this repo's Netlify deploy: cockpit at `/`, per-site
at `/s/:slug`, behind Google sign-in (`DASHBOARD_ALLOWED_EMAILS`). It sorts every visible site into five
tiers — `broken`, `attention`, `watch`, `healthy`, `pre-launch` (`src/dashboard/fleet-cockpit.ts:77`) —
worst-band-wins on the severity ladder (`src/alerts/ladder.ts`, P1-78b), with the watch band being
the soft zone beneath the alert floor (a Lighthouse score in [75, 85), a check stale past 30 days).
A watch reason the operator has explicitly accepted is routed to `acceptedReasons` and leaves the
band rather than raising it (`fleet-cockpit.ts:381`, `:444`, `:452`).

**The "Needs you" feed** is real and is the thing to read first
(`src/dashboard/fleet-cockpit.ts:630–750`, built by `buildNeedsYouFeed`, rendered as the triage page's `needs-you` section,
`cockpit/src/routes/triage/+page.svelte:44–64`).
One row per site, every reason combined, ordered `broken` → `attention` → `watch` → `approval`,
critical-first within `broken` and `attention`. The level comes from `src/alerts/ladder.ts`. A vuln still
inside its auto-fix wait does not appear; the waits are in `src/alerts/waiting.ts`. If the feed is
empty, nothing needs you.

---

## 2. What is safe to ignore for a week

**Almost everything — and the reason is a feature, not an accident: a client-facing report goes
out only on a human approval, or, for a Maintenance report, when it is due and has nothing
wrong.** The send run approves that second kind itself (`src/reports/unattended.ts`). It never
does so for a report with a note, an override or a hidden analytics block, a site's first
report, one over 7 days late, or one whose cycle has moved to a later date. To hold one back, add a note to it on the site's page. Two independent gates:

- `cockpit/src/lib/server/endpoints/approve-report.ts:73` — `requireOperator(req, { wants: "json" })`. Every
  approval by a person runs through the operator sign-in (Google, or the fallback password), checked before any store read, behind a
  CSRF check. No credential, no approval.
- `src/reports/send/orchestrate.ts:261–283` — `sendOne` **throws** rather than send when the health
  gate is not clear, _even if "Approved to send" was set directly in the database_. The row is
  skipped, `Sent at` stays null, and the at-least-once retry is preserved.

So the worst case for the report pipeline over a week is that the other drafts pile up unsent. Nothing
wrong reaches a client because nobody was watching. **Do not go looking for a way to send
them.** There is a logged send-anyway override (`?override=1` plus a written reason); it is for
the operator, not for a week of cover.

Everything below degrades harmlessly. Leave it:

| Signal                                         | What actually happens over a week                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Renovate PRs sitting open, green and unmerged  | Renovate runs every 12 hours and merges from inside its own run. Green + unmerged is far more often a rule working than a rule broken — under a grouped preset a single held package makes the whole branch non-automergeable. Naming the rule that would have to permit the merge is a prerequisite to calling anything stuck.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| A Prismic drift ack expiring                   | When `prismicAckUntil` passes, the drift alarm comes back: that is the mute ending, not a new break. An alarm on a site whose ack has NOT expired is different: tonight's report is no longer the one the operator accepted, which can be a new finding (#1608). It can wait for the operator, but it is not noise, so do not re-ack it to quiet it. Acks carry the expiry and the accepted report, `prismicAckDrift`, set in one statement that binds the expiry and the site's Name: `UPDATE sites SET prismic_ack_until = ?, prismic_ack_drift = (SELECT prismic_models_drift FROM site_health WHERE site_health.site_id = sites.id) WHERE name = ?` (`PRISMIC_ACK_UPDATE_SQL`; the check is `prismicAckCovers` in `src/alerts/digest-collectors.ts`). Run it while the site shows the reviewed `fail`: on a `pass` or `unknown` night it copies a null or an error text and the ack covers nothing (it fails safe, but looks taken), so check `prismic_ack_drift IS NOT NULL` afterwards. An ack never mutes `unknown` or staleness, and one with no recorded report mutes nothing. |
| A red nightly that goes green on the next run  | Every tracking issue in section 1 auto-closes on recovery. One red night in a week is noise; the same issue still open on day three is not.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Drafts accumulating in the approve queue       | See the two gates above. This is the system working.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Lighthouse scores drifting into the watch band | Watch is the soft band beneath the alert floor, by design (`src/dashboard/fleet-cockpit.ts:75–77`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |

---

## 3. What is not safe to ignore

### 3.1 A form submission that cannot be placed — the lead path

This is the only failure in the fleet that used to lose something irreplaceable and silently.
It no longer does, but it now needs someone to finish the recovery.

**How it works today** (shipped in
[#785](https://github.com/reddoorla/reddoor-maintenance/pull/785), merged 2026-09-14). A public
form POST reaches `src/forms/ingest.ts`. If the site lookup **throws** (the store is down) or
**resolves to null** (a real fleet site with no row — a half-finished `ensure-site`, a deleted
row), the one writer `captureDeadLetter` (`src/forms/ingest.ts:206–217`) writes the whole raw
payload, the Turnstile verification and the error into the `submission_deadletter` table and
logs `[ingest] lead for '<slug>' dead-lettered as <id>`. The throw path returns an honest
`accepted`; the unknown-slug path keeps its `unknown-site` status so the submitting site still
learns its slug does not resolve, but **the lead now exists somewhere**
(`src/forms/ingest.ts:223–252`). Probes (`testMode`) are never dead-lettered.

**What a week-long break looks like now.** The queue grows and the alarm gets louder, not
quieter. `collectDeadLetterAlerts` (`src/alerts/digest-collectors.ts:609–643`) raises one
`deadletter` attention item per slug, counting unreplayed rows, and it reaches both the cockpit
and the digest. Two shapes:

- The slug **resolves** to a fleet site (any status: replay places an archived site's lead
  too). Since Operator decision 87 (2026-10-20) it waits two replay cycles first: until 12
  hours after the oldest unreplayed row's `received_at`, it shows only on that site's page, as
  a dotted _waiting:_ chip, and stays off the cockpit, the Needs-you feed and the digest. After
  that it reads _N leads dead-lettered, the oldest not replayed for H h — the 6-hourly replay
  has not placed them; run `db replay-deadletters` to see why_, badged WORSE that day (NEW if
  the digest never saw it), and links to that site's page. A site with no cockpit card
  (archived, pre-launch, or an unrecognized Status) still has its page; on the cockpit its item sits in the _Not on any site card_
  lane, linked.
- The slug resolves to **no** fleet site. The item reads _N leads dead-lettered for '&lt;slug&gt;',
  which resolves to NO fleet site — leads are being dropped; run `ensure-site <slug>` then
  `db replay-deadletters`_, and is rendered card-less with **no** link (a `/s/<slug>` link would
  404). This is the serious one: it means submissions are arriving for a site the system no
  longer believes in.

**What drains it.** The `forms-deadletter-replay` workflow runs the command below every six
hours (`.github/workflows/forms-deadletter-replay.yml`), so a transient outage recovers without
anyone remembering to. It is single-flight — two concurrent replays would each re-ingest the
same row and duplicate a lead. The job gates on the `DEADLETTER_REPLAY` marker and is **red**
only for the two shapes nothing else reports (`unmarked`, `unreadable`, below); rows merely
still queued are a warning, because the attention item above is already that alarm.

**How to replay by hand.** From this repo, after `pnpm build`:

```sh
node dist/cli/bin.js db replay-deadletters
```

It re-runs each queued payload through the same ingest function, resolving sites through the
same lookup the live path uses — Turso's `getSiteBySlug`, and nothing else — so it needs only
the Turso credentials (plus `RESEND_API_KEY` to email
the recovered leads). It prints one line per row and then a summary:

```
DEADLETTER_REPLAY replayed=<n> still_failing=<n> unmarked=<n> unreadable=<n>
```

Exit code is 1 while anything is still **owed**, which is three different things:

- `still_failing` — the site does not resolve yet. Run `ensure-site <slug>` and replay again,
  or record a decision with `--abandon`. Nothing was written for these rows.
- `unmarked` — the lead **was** re-ingested (the printed `UNMARKED` line names the submission
  that now exists) but the terminal mark could not be written. The row is therefore still
  queued, and **replaying again before it is reconciled mints a duplicate of that lead**. Mark
  it by hand (or abandon it, the submission already exists) before the next scheduled run.
- `unreadable` — the row's stored JSON will not decode, so it can never replay. Repair the
  stored value or retire the row with `--abandon <dl_…> --reason "…"`. It is left untouched and
  still counts toward the alarm above; nothing deletes it.

If Resend is unconfigured the replay still
runs and the recovered leads land un-emailed (`notify=failed`) rather than blocking — you can
re-notify later, but the lead is saved either way (`src/cli/commands/db.ts:65–167`). If the
alarm named an unresolvable slug, run `ensure-site <slug>` **first**, then replay.

### 3.2 Turnstile stops minting tokens on a site

A Turnstile sitekey is bound to a list of hostnames. A sitekey served from a hostname that is
**not** on its widget's list does not degrade — it throws `Error: 110200`, renders no iframe and
mints **no token at all**. On a site with `Require Turnstile` checked, that buckets 100% of real
leads as spam. Nothing in this repo touches the Cloudflare allowlist. The nightly `form-e2e` probe
writes a `fail` on 110200, but only on sites that declare `forms.testMode`; `/health` sees only the env var.
(`docs/runbooks/turnstile-widgets.md`, `docs/runbooks/require-turnstile-rollout.md`.)

The trap that produces this: a widget holds 10 hostnames on the free tier, `TURNSTILE_SITE_KEY_1`
("Forms 1") has been full for a while, and copying that sitekey onto a new site produces the
silent-110200 state — as it did on 2026-09-04
([#689](https://github.com/reddoorla/reddoor-maintenance/issues/689)). **Moving a site from
`*.netlify.app` to its real domain breaks Turnstile until the new hostnames are allowlisted.**
If a site launched or changed domain this week, check this first. The runbook has the read-only
widget-capacity listing and the add-a-site steps.

A **secret** problem is less dangerous than a hostname problem, because verification fails
open: a secret/config error, a Cloudflare `internal-error`, a network timeout or an unknown
code all return `unverifiable`, not `fail`. Only `invalid-input-response` (a forged token) is a
definite negative (`src/forms/turnstile.ts:92–109`). So a wrong secret costs you the spam gate,
not the leads — unless the site has `Require Turnstile` on.

### 3.3 Turso quota

The org's plan carries `overages: false`, which means **crossing a quota BLOCKS reads and
writes rather than billing for them** — and Turso is the only store there is. So a quota crossing is a total outage of the lead path, the dashboard and the report
pipeline at once (`src/db/usage.ts:3`, `src/cli/commands/db.ts:280`,
`.github/workflows/fleet-db-backup.yml:346`).

The `quota` job inside `fleet-db-backup` checks headroom nightly and files **"Turso plan quota
needs attention"** if it does not return `verdict=ok`. Treat that issue as urgent — it is the
one alarm in the fleet that fires _before_ a wall rather than after one. Note that the check
reads the Platform API with the **account-level** `TURSO_FLEET_USAGE` token; the database-level
`TURSO_AUTH_TOKEN` cannot read quota. The probe has timed out once (2026-08-29, the job's
5-minute limit); a probe failure reds the job rather than reading as headroom, which is the
right direction but means a red quota job is sometimes the probe, not the plan.

### 3.4 A bounced or complained-on report

`collectDeliveryFailures` (`src/alerts/digest-collectors.ts:295–317`) raises an attention item
for any report row whose `deliveryStatus` is `bounced` (warning) or `complained` (**critical**).
A spam complaint from a client is worth a same-day human reply; do not let it sit a week.

---

## 4. Where the credentials are, and who can reach them

Names and locations only. Nothing below is a value, and you should not need to print one.

| Where                                     | What lives there                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `~/.config/reddoor-maint/credentials.env` | **Everything except Discord.** Loaded into `process.env` by `loadCredentialsIntoEnv`, which never overwrites a variable already set (`src/util/credentials.ts:51–67`). Path respects `$XDG_CONFIG_HOME`. Names in use across the codebase include `RESEND_API_KEY`, `RESEND_WEBHOOK_SECRET`, `TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN`, `TURSO_FLEET_USAGE`, `TURSO_ORG`, `TURNSTILE_SECRET_KEY{,_2,_3,_4}`, `FORMS_INGEST_TOKEN`, `PROSPECT_EDIT_TOKEN`, `DASHBOARD_PASSWORD`, `DASHBOARD_BASE_URL`, `GH_TOKEN`, `GITHUB_TOKEN`, `NETLIFY_PAT`, `PRISMIC_ACCESS_TOKEN`, `PRISMIC_WRITE_TOKEN`, `GA_SA_KEY_PATH`, `GA_SUBJECT`, `OPERATOR_EMAIL`. `GITHUB_TOKEN` may be left OUT: `readGitHubConfig` (`src/github/config.ts`) falls back to `gh auth token` when it is unset, and a set-but-dead file value actively overrides the working keyring (#665) — `gh auth login` once is the single source of truth. |
| The repo `.env`                           | **Discord only.** `DISCORD_BOT_KEY` **is** the bot token — use it directly as `Authorization: Bot $DISCORD_BOT_KEY`. There is no `DISCORD_BOT_TOKEN` anywhere; do not hunt for one (`reddoorla/reddoor-workspace` `CLAUDE.md`, "Discord and client comms").                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| GitHub Actions secrets + variables        | The nightlies read the same names as repo **secrets**, plus `BACKUP_PASSPHRASE`, which exists only here and on the operator's machine. `OPERATOR_EMAIL` is an Actions **variable** — set in CI and nowhere else, which is exactly how a fleet digest once landed in the client inbox from a local run (`src/util/operator.ts`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Netlify site env                          | The central deploy's own copy: the full list with purposes is the table in `README.md` §"Site deployment (Netlify + Resend)". These are set in the Netlify UI, not from this repo.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| 1Password (Personal vault)                | Six **client** credential items, imported and verified byte-for-byte (`docs/meta-week/04-journal-beat-by-beat.md:3230–3235`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| GitHub org                                | `reddoorla`. Repo admin, Actions secrets, branch protection and the secret-scanning alerts all live at the org or per-repo level here.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |

**`TURSO_FLEET_USAGE` is not `TURSO_AUTH_TOKEN`.** The first is an account-level Platform API
token that can read plan quota; the second is a database-level token that cannot. A third,
`TURSO_RESTORE_AUTH_TOKEN`, is read only by `db restore` (section 6).

**Who can reach any of this today: the operator, and only the operator.** The credentials file
is one file on one laptop; `BACKUP_PASSPHRASE` is on that same laptop and in a **Personal**
1Password vault; the Discord token is in an untracked repo `.env`. A second person covering a
week would need, per system:

- GitHub — membership in the `reddoorla` org with admin on this repo (to read Actions logs,
  re-run workflows, and see the tracking issues).
- Netlify — access to the team that owns the central site, to read function logs and env.
- Turso — access to the org that owns the database, plus the two token kinds above.
- Resend — access to the sending domain and the webhook endpoint config.
- Cloudflare — access to the account holding the Turnstile widgets.
- 1Password — the client-credential items, which are currently in a Personal vault.
- Discord — membership in the **reddoor creative** guild.
- The operator's machine — `~/.config/reddoor-maint/credentials.env` and the repo `.env`.

How any of that gets granted is the operator's call, not this page's.

---

## 5. How to reach clients, per channel

Three channels, and they are not interchangeable.

**Discord — where the conversations actually are.** Guild **reddoor creative**,
`1199077765144662046`, with 109 text channels, roughly one per project (`#sonder`,
`#hedloc-web`, `#beachfront-dentistry-website`, …). Plain REST at
`https://discord.com/api/v10` — e.g. `GET /channels/{id}/messages?limit=N` with
`Authorization: Bot $DISCORD_BOT_KEY`. There is no MCP server and no script; curl it.

Two constraints (`reddoorla/reddoor-workspace` `CLAUDE.md`, "Discord and client comms"):

- **The bot is a reader.** It authenticates as "Message Reader". Use it to catch up on a
  channel, not to post as Reddoor.
- **Know who is internal before you write anything.** Project channels contain Reddoor staff
  **and** clients. In `#sonder`, `timholmes_62898` and `nicole_35266` are internal and **Josh**
  is the client — so a note "for Tim" is a colleague note, not a client email. Read enough of a
  channel to place people first.

Do **not** read Discord through the browser: `discord.com` in the local Chrome profile is
logged out, and logging in as the operator is not yours to do. `discord.com` is also off the
sandbox network allowlist, so curl it unsandboxed.

Some channels (`#new-business`, `#schedule`, `#msot`, `#rd-marketing`) have no operator
participation at all — if something needs a Reddoor voice this week, a colleague already in
that channel is the right sender, not you via a bot.

**Email — via Resend, and only through the report queue.** Two producers:

- Monthly/maintenance reports — `daily-reports` drafts what is due, and sends what a human
  has approved, plus Maintenance reports with nothing wrong (section 2).
- The announcement email — `announce [site]` drafts the monthly-report announcement for every
  `maintenance` site into the same approve queue and **never sends**; the operator approves and
  the next send run delivers (`src/cli/commands/announce.ts:20–25`). It flags
  `⚠ recipient missing` per site rather than guessing.

Delivery outcomes come back through the Resend webhook
(`netlify/functions/resend-webhook.mts`, gated on `RESEND_WEBHOOK_SECRET`) and surface as the
bounce/complaint attention items in §3.4.

**The per-site recipient field.** Who a report actually reaches is configured per site, not per
message: `Report recipients (To)` and `Report recipients (CC)` in the site details on its console
page (`/s/<slug>`), stored in Turso as `sites.report_recipients_to` / `report_recipients_cc`
(`src/dashboard/site-details.ts:101–102`, `src/db/fleet-state.ts:135–136`). Form
notifications have their own per-site routing, including field-value → recipient routes with a
fallback (`NotifyRouting`, `src/fleet/site-row.ts:23–41`).

> **Not a trap — MSOT and Revogen share a recipient on purpose.** Both sites resolve to
> `accounting@revogenbiologics.com`. The Lane 2 preflight recorded this as a defect
> (`docs/meta-week/14-lane2-decisions-log.md`, S4 defect (4)), and sessions kept re-raising it.
> The operator settled it on 2026-09-29: the address is correct for both. Do not flag it.

---

## 6. Restoring the database (Turso)

Promoted here from the 2026-08-17 store-migration plan in `docs/superpowers/plans/`, Phase 5
("Rollback is rehearsed") and Phase 1.5. **Turso is the only store there is** — this is the
procedure that gets the fleet back.

**The backup.** `fleet-db-backup` runs nightly, dispatched by the `fleet-nightly` conductor
(the 06:07Z clock, with a 02:17Z fallback cron) (`.github/workflows/fleet-db-backup.yml`). It dumps Turso over plain SQL through the same
database-level url + token the other nightlies hold, asserts the dump actually contains site
rows, loads it into a scratch engine and compares restored row counts against the **origin
manifest** the dump carries, encrypts it with `gpg --symmetric --cipher-algo AES256` under
`BACKUP_PASSPHRASE`, then **decrypts the `.gpg` it is about to upload and re-runs the same
verification on the round-tripped copy** before publishing it as an Actions artifact
(`turso-backup-<run_id>`, 30-day retention). A run that cannot verify refuses to upload.
On the first night of each UTC month the same **encrypted** file is also copied to Dropbox as
`/Processes & Procedures/Backups/turso/turso-YYYY-MM.sql.gpg` (team space, kept indefinitely; Operator
decisions 97(g)), from `main` only, once the three `DROPBOX_*` Actions secrets are set (until
then the run only warns). That copy never fails the backup. A failed copy, or a red or cancelled
run on the first of the month, files "Monthly Dropbox backup copy failing"; dispatching
`fleet-db-backup` on `main` with `dropbox_copy: true` takes the copy again. Dispatch it when no
`fleet-db-backup` run is in progress: the workflow keeps one run queued, so a nightly dispatched
behind a waiting retake cancels the retake before it starts. A retake overwrites that month's
file, so each month keeps the last copy taken in it.

**The restore, as rehearsed** — every command below was checked against the tree on 2026-09-14,
and a fresh session with only this section was asked to dry-run it; what it could not find is now
written in.

1. **Download the newest artifact** from a green `fleet-db-backup` run (artifact
   `turso-backup-<run_id>`, one file, `dump.sql.gpg`, kept 30 days):

   ```sh
   cd ~/Documents/GitHub/reddoor-maintenance
   run=$(gh run list --repo reddoorla/reddoor-maintenance --workflow fleet-db-backup.yml \
     --status success --limit 1 --json databaseId --jq '.[0].databaseId')
   gh run download "$run" --repo reddoorla/reddoor-maintenance -n "turso-backup-$run" -D restore
   cd restore
   ```

   Or, when no artifact is left (GitHub has lost or locked it, or the newest is past 30 days),
   download `turso-YYYY-MM.sql.gpg` from Dropbox `/Processes & Procedures/Backups/turso` (the newest month),
   then `cd ~/Documents/GitHub/reddoor-maintenance && mkdir -p restore && cd restore`, save it
   there as `dump.sql.gpg`, and carry on. It is the same kind of encrypted dump, taken on the first
   night of its month, so it can be up to a month older than the last green nightly; everything
   written after it is lost. Two differences from an artifact:
   - It decrypts with the `BACKUP_PASSPHRASE` that was current in that month. **If the passphrase
     is ever rotated, keep the old value beside the new one in 1Password, labelled with the last
     month it encrypted.** For an older copy, in step 2 run `export BACKUP_PASSPHRASE='<that
value>'` after loading `credentials.env` and before `gpg` (loading the file afterwards puts
     the current value back); a wrong passphrase fails with gpg's "bad session key".
   - Its schema may be older than this checkout's code. After step 4, from the repo root, bring
     the new database up to date:

     ```sh
     TURSO_DATABASE_URL=<libsql url from step 3> TURSO_AUTH_TOKEN=<token from step 3> \
       node dist/cli/bin.js db migrate
     ```

     It applies only what `_migrations` lacks, and prints `Already up to date.` when nothing is
     owed (and `Restored the cockpit_version counter row` if the dump had lost it).

2. **Decrypt it** with `BACKUP_PASSPHRASE`. The value lives in
   `~/.config/reddoor-maint/credentials.env` on the operator's machine
   (`docs/meta-week/_research/challenge-evidence-audit.md:301`) and, for CI only, as a repo
   Actions secret you cannot read back. Load the file without printing it, then decrypt:

   ```sh
   set -a; . ~/.config/reddoor-maint/credentials.env; set +a
   gpg --batch --quiet --decrypt \
     --passphrase "$BACKUP_PASSPHRASE" \
     --output dump.sql dump.sql.gpg
   ```

3. **Create a NEW, EMPTY Turso database** and mint a database-level token for it, with the
   `turso` CLI (installed at `~/.turso/turso`; `turso auth login` is a browser OAuth login
   on the Turso org that owns the fleet — section 4 lists that access). Do **not** run
   `db migrate` against it first: step 4 refuses a non-empty target.

   ```sh
   turso auth login
   turso db create fleet-restore-YYYYMMDD
   turso db show fleet-restore-YYYYMMDD --url      # the libsql:// url for --url below
   turso db tokens create fleet-restore-YYYYMMDD   # the token; it becomes TURSO_AUTH_TOKEN in step 5
   ```

4. **Restore into it.** From the repo root (`cd ..` out of `restore/`, and pass
   `--file restore/dump.sql`), install and build first (`pnpm install --frozen-lockfile && pnpm build` —
   `dist/` on the operator's machine may be stale), then:

   ```sh
   TURSO_RESTORE_AUTH_TOKEN=<token from step 3> \
     node dist/cli/bin.js db restore \
       --file restore/dump.sql \
       --url <libsql url from step 3>
   ```

   `--url` never defaults — production is deliberately out of reach
   (`src/cli/commands/db.ts:217`). Expect a line of this shape, and exit 0:

   ```
   RESTORE loaded=true tables=11 rows=803 blob_bytes=7777769 mismatches=0
   ```

   The row and byte figures are whatever the dump carried (those are the 2026-08-31 values);
   what you are checking is `mismatches=0`. Row and byte counts are compared against the
   dump's origin manifest, so a restore that "succeeded" with fewer rows than the origin held
   exits non-zero with a `✗` line per mismatch (`src/cli/commands/db.ts:256–276`). Three
   refusals you may see instead, each naming itself: `RESTORE refused=auth-token-absent` (a
   remote url with no token), `RESTORE refused=manifest-absent` (not a dump this tool
   produced), and `RESTORE refused=target-not-empty`.

5. **Repoint `TURSO_DATABASE_URL` at the new database.** This is the step the rehearsals never
   needed and the one most likely to be missed. `db restore` refuses a non-empty target
   (`RESTORE refused=target-not-empty`, `src/cli/commands/db.ts:241–243`) — a restore is for an
   EMPTY target, so a real recovery **always lands on a new database**, and nothing points at it
   until you say so. Set two names, `TURSO_DATABASE_URL` (the url from step 3) and
   `TURSO_AUTH_TOKEN` (the token from step 3 — the same value you passed as
   `TURSO_RESTORE_AUTH_TOKEN`), in both places:
   - this repo's **GitHub Actions secrets** (every nightly reads them):
     `gh secret set TURSO_DATABASE_URL --repo reddoorla/reddoor-maintenance` and the same for
     `TURSO_AUTH_TOKEN`; each prompts for the value.
   - the central **Netlify project `reddoor-maintenance`**
     (app.netlify.com → Projects → reddoor-maintenance → Site configuration → Environment
     variables; the dashboard and the forms functions 500 without `TURSO_DATABASE_URL`), then
     Deploys → Trigger deploy.

   The operator's own `credentials.env` still names the old database; leave a note for them.

6. **Verify.** Curl the central site's health endpoint and check it reports
   `TURSO_DATABASE_URL` as present (presence only, never values; `README.md` §"Site
   deployment", step 3). The cockpit's host is `https://dashboard.reddoorla.com` — the code
   default in `src/dashboard/handler-helpers.ts`, overridable by `DASHBOARD_BASE_URL`, and
   a CNAME to `reddoor-maintenance.netlify.app` at `reddoorla.com`'s DNS. Moving it again
   follows the order in the Google-auth spec's "Deploy-time" (domain and certificate, then
   the Google redirect URI, then the base URL), or sign-in breaks. The old host
   `https://reddoor-maintenance.netlify.app` stays live with no redirect, and must: every
   fleet site's `FORMS_INGEST_URL` and the Resend webhook registration POST to it
   (maintenance#2238). Check both hosts:

   ```sh
   curl https://reddoor-maintenance.netlify.app/.netlify/functions/resend-webhook
   curl https://dashboard.reddoorla.com/.netlify/functions/resend-webhook
   ```

   Then load the cockpit at `https://dashboard.reddoorla.com/`, and re-run the backup by hand —
   `gh workflow run fleet-db-backup.yml --repo reddoorla/reddoor-maintenance` — and confirm it
   goes green. Note what that proves: the nightly reads the Actions secrets, so a green run
   confirms step 5 landed, not step 4.

7. **Delete the plaintext dump.** `restore/dump.sql` is the whole fleet database, client leads
   included, unencrypted. Once step 6 is green, and in any case before you leave the machine, even
   if step 4 or 6 failed, from the repo root:

   ```sh
   rm restore/dump.sql
   ```

   `restore/` is git-ignored (`/restore/` in `.gitignore`, pinned by
   `tests/docs/restore-ignored.test.ts`), so a `git add -A` cannot stage it in this public
   repository, but the ignore only keeps it out of git: the file stays on the disk until you
   remove it. `dump.sql.gpg` is encrypted and may stay.

### Three traps

- **Never pipe a dump through `pnpm exec`.** It writes warnings to **stdout**, which lands
  inside the SQL and corrupts the dump. Invoke the binary directly — `./node_modules/.bin/tsx`
  locally, or `node dist/cli/bin.js` as every workflow step does.
- **`gpg` may not be installed.** It was not on the operator's Mac when the backup path was
  first reviewed, on the only machine holding the passphrase
  (`docs/meta-week/04-journal-beat-by-beat.md:2766–2768`). Check `gpg --version` before you
  need it, not during an incident.
- **Never delete or drop `cockpit_version` by hand.** Migration 0048's triggers bump its one row
  on every write to the ten tables the cockpit snapshot reads. With the row deleted,
  `/api/cockpit/version` answers 502, the cockpit re-reads its whole snapshot on every
  navigation, and it never offers a reload; with the table dropped, every write to those tables
  fails with `no such table: main.cockpit_version`, form-ingest's leads included. Either way,
  run `node dist/cli/bin.js db migrate` against the store: it puts the table and row back and
  says `Restored the cockpit_version counter row`. Then redeploy this repo's Netlify site, which serves the
  cockpit and form-ingest, if it ran across the drop (a local connection that saw it keeps failing),
  and reload every open cockpit tab: the counter restarts at 0, so an old tab could read an
  equal number over different rows (#1692, #1702).

### Why you can trust this

The rollback has been rehearsed **three times**, not once
(the 2026-08-17 store-migration plan in `docs/superpowers/plans/`, Phase 5): once into a
local `turso dev` target; once into a real hosted database — which is what exposed that
`db restore` sent no auth token, a defect neither `:memory:` nor `turso dev` could show; and
once on 2026-08-31 against the **actual nightly artifact**, decrypted locally with
`BACKUP_PASSPHRASE` and restored into a fresh hosted database, giving
`RESTORE loaded=true tables=11 rows=803 blob_bytes=7777769 mismatches=0` and independently
confirmed with a `turso db shell` count check. A full fleet restore takes seconds.

The untested half is step 5. Everything up to it has been done for real; the repoint has not.
