// src/alerts/digest-collectors.ts
import { hasUnroutedLeads } from "../forms/notify.js";
import { keepsClick, lastUnattendedDay } from "../reports/unattended.js";
import type { AttentionItem } from "./attention.js";
import {
  allActionableVulnsTransitive,
  isDashboardVisible,
  siteSlug,
  ACTIVE_STATUSES,
  isPreLaunch,
  isArchivedStatus,
  type WebsiteRow,
} from "../fleet/site-row.js";
import type { ReportRow } from "../reports/report-fields.js";
import { approveBlockers, type PreflightFinding } from "../reports/preflight.js";
import { searchEnrolled } from "../reports/search-enrolled.js";
import { heldUntilDue, sendDayLabel } from "../reports/due.js";
import type { NotifyBounceCounts } from "../db/submissions.js";
import { TRIAGE_PATH } from "../dashboard/home-path.js";

/** Build the same `/s/<slug>` dashboard link the M3 ready-section uses, trailing-slash-safe.
 *  An empty Name slugs to "" and `/s/` is a dead link — fall back to the triage
 *  page (TRIAGE_PATH, `/triage`), exactly like the ready-section does. */
function dashboardUrl(baseUrl: string, siteName: string): string {
  const root = baseUrl.replace(/\/$/, "");
  const slug = siteSlug(siteName);
  return slug ? `${root}/s/${slug}` : `${root}${TRIAGE_PATH}`;
}

/**
 * A GitHub-signals sweep older than this (or never run) is no longer trustworthy:
 * a repo whose nightly probe THREW stops being re-swept, so its persisted
 * `Default Branch CI` / `Renovate Failing CIs` freeze at their last value forever
 * — a phantom 🔴 that can never clear. 3 days ≈ 3× the daily sweep interval, so a
 * single missed/flaky run doesn't drop a real signal. The CI/Renovate collectors
 * (only) skip a site whose `githubSignalsAt` is staler than this. Vuln/Lighthouse/
 * delivery signals come from other sweeps and are unaffected.
 */
const GITHUB_SIGNALS_STALE_DAYS = 3;
const SEARCH_CONSOLE_STALE_DAYS = 3;
/** The key of the one fleet item that says the sweep itself is behind. */
export const GITHUB_SIGNALS_STALE_KEY = "github-signals-stale";
const MS_PER_DAY = 24 * 60 * 60 * 1000;

/** True when a site's GitHub-signals sweep is too old (or never ran) to trust the
 *  persisted CI/Renovate fields. A null `githubSignalsAt` (never swept) is stale —
 *  there's no sweep to vouch for the values. A future timestamp (now - swept < 0)
 *  is fresh. `now` is injected so the gate is testable. */
function gitHubSignalsStale(swept: string | null, now: Date): boolean {
  if (swept === null) return true;
  const ageMs = now.getTime() - Date.parse(swept);
  if (!Number.isFinite(ageMs)) return true; // unparseable timestamp → don't trust it
  return ageMs > GITHUB_SIGNALS_STALE_DAYS * MS_PER_DAY;
}

/** Renovate auto-fix dispatches for one vuln episode before it's "exhausted" (manual fix needed). */
export const AUTO_FIX_EXHAUSTED_CYCLES = 3;

/**
 * One attention item per site carrying current critical+high vulns (medium/low omitted
 * per the locked threshold). PURE: takes already-fetched Websites rows. `metric` is the
 * critical+high count (so a rising count diffs as WORSE); `severity` is `critical` when
 * any critical exists, else `warning`. Null counts (never audited) read as 0 → skipped.
 * Once `securityAutoFixAttempts` reaches AUTO_FIX_EXHAUSTED_CYCLES the item is flagged
 * `autoFixExhausted` (forced-critical, escalated title) — Renovate tried and couldn't fix it.
 * EXCEPT when the persisted advisories prove every critical/high vuln is TRANSITIVE: then
 * nightly dispatches were green no-ops (no direct dep to bump — the fix rides the weekly
 * lockfile window), "auto-fix failed" would be a lie, and a stale pre-fix counter must not
 * escalate (Sonder said "auto-fix failed (5×)" on exactly this, 2026-08-10). Those sites get
 * an honest transitive-only title, keep count-based severity, and carry `transitiveOnly`.
 * Unknown relationship data never mutes.
 *
 * Emission is UNCONDITIONAL. `markWaiting` (src/alerts/waiting.ts) then decides, from
 * the snapshot's `firstFlaggedAt`, whether a non-exhausted vuln is still waiting on
 * Renovate; a waiting vuln reaches only the site page. Past its threshold it reaches
 * the digest and the cockpit's amber Watch. An exhausted vuln is a hard break on the
 * cockpit (assignTier), and only it pierces the pre-launch mute (piercesPreLaunchMute).
 */
export function collectVulnAlerts(sites: WebsiteRow[], baseUrl: string): AttentionItem[] {
  const items: AttentionItem[] = [];
  for (const s of sites) {
    const critical = s.securityVulnsCritical ?? 0;
    const high = s.securityVulnsHigh ?? 0;
    const metric = critical + high;
    if (metric <= 0) continue;
    const attempts = s.securityAutoFixAttempts ?? 0;
    const transitiveOnly = allActionableVulnsTransitive(s.securityAdvisories);
    const exhausted = !transitiveOnly && attempts >= AUTO_FIX_EXHAUSTED_CYCLES;
    const noun = metric === 1 ? "vuln" : "vulns";
    items.push({
      key: `vuln:${s.id}`,
      kind: "vuln",
      siteName: s.name,
      title: exhausted
        ? `${metric} critical/high ${noun} — auto-fix failed (${attempts}×)`
        : transitiveOnly
          ? `${metric} critical/high ${noun} — transitive-only, fix rides the weekly lockfile window`
          : `${metric} critical/high ${noun}`,
      url: dashboardUrl(baseUrl, s.name),
      severity: exhausted || critical > 0 ? "critical" : "warning",
      metric,
      ...(exhausted ? { autoFixExhausted: true } : {}),
      ...(transitiveOnly ? { transitiveOnly: true } : {}),
    });
  }
  return items;
}

/** Absolute floor below which a Lighthouse category is "Needs attention" (Tucker's call). */
export const LIGHTHOUSE_FLOOR = 75;

/** The four Lighthouse categories, each mapped to its WebsiteRow score field, URL slug,
 *  and the human label rendered in the digest title. Order is the operator's reading order. */
export const LIGHTHOUSE_ALERT_CATEGORIES: ReadonlyArray<{
  field: "pScore" | "rScore" | "bpScore" | "seoScore";
  slug: string;
  label: string;
}> = [
  { field: "pScore", slug: "performance", label: "Performance" },
  { field: "rScore", slug: "accessibility", label: "Accessibility" },
  { field: "bpScore", slug: "best-practices", label: "Best Practices" },
  { field: "seoScore", slug: "seo", label: "SEO" },
];

/**
 * One attention item per Lighthouse category below the absolute floor (75) for each site.
 * PURE: takes already-fetched Websites rows. Categories are Performance/Accessibility/
 * Best-Practices/SEO. A null score (never audited) or a score >= 75 is skipped. The
 * `metric` is the DEFICIT (`100 - score`): a lower score → higher metric, so a category
 * that drops further diffs as WORSE and one that first crosses below 75 diffs as NEW —
 * which is how `diffAttention`'s "WORSE on increase" rule reads an inverted score. `key`
 * is `lighthouse:<siteId>:<categorySlug>`, so the four categories stay distinct per site.
 */
export function collectLighthouseAlerts(sites: WebsiteRow[], baseUrl: string): AttentionItem[] {
  const items: AttentionItem[] = [];
  for (const s of sites) {
    for (const cat of LIGHTHOUSE_ALERT_CATEGORIES) {
      const score = s[cat.field];
      if (score === null || score >= LIGHTHOUSE_FLOOR) continue;
      items.push({
        key: `lighthouse:${s.id}:${cat.slug}`,
        kind: "lighthouse",
        siteName: s.name,
        title: `Lighthouse ${cat.label} ${score} (below ${LIGHTHOUSE_FLOOR})`,
        url: dashboardUrl(baseUrl, s.name),
        severity: "warning",
        metric: 100 - score,
      });
    }
  }
  return items;
}

/**
 * One attention item per report whose `deliveryStatus` is a failure (`bounced` or
 * `complained` — `delivered`/`pending` are ignored). PURE: takes already-fetched
 * Reports rows + a record-id→site map. A complaint ranks above a bounce (locked
 * threshold), so `severity` is `critical` for complained / `warning` for bounced.
 * `metric` is 1 (a binary event). Orphans (siteId not in the map) are skipped, as
 * the M3 ready-section does, so the digest never renders a broken link. The diff
 * key is the report RECORD id, so two failures on one site stay distinct.
 */
function healthAsk(message: string): string {
  const head = message.split(" — ")[0]!;
  const failing = head.match(/^(.*): failing$/);
  if (failing) return `${failing[1]} (failing)`;
  const pending = head.match(/^(.*): not yet green \((.*)\)$/);
  if (pending) return `${pending[1]} (${pending[2]})`;
  return head;
}

export function preflightAskParts(fails: readonly PreflightFinding[]): {
  fixes: string[];
  health: string[];
} {
  const fixes: string[] = [];
  const health: string[] = [];
  for (const f of fails) {
    switch (f.check) {
      case "recipients-missing":
        fixes.push("set Report recipients (To)");
        break;
      case "header-image-missing":
        fixes.push("add a Header image");
        break;
      case "header-image-not-image":
        fixes.push("replace the Header image with an image file");
        break;
      case "report-scores-missing":
        fixes.push("give the report its Lighthouse scores");
        break;
      case "health-gate":
        health.push(healthAsk(f.message));
        break;
      default:
        fixes.push(f.message);
    }
  }
  return { fixes: [...new Set(fixes)], health: [...new Set(health)] };
}

function healthField(message: string): string {
  const head = message.split(" — ")[0]!;
  const m = head.match(/^(.*): (?:failing|not yet green \(.*\))$/);
  return m ? m[1]! : head;
}

export function preflightAskKeys(fails: readonly PreflightFinding[]): string[] {
  const keys = new Set<string>();
  for (const f of fails) {
    if (f.check === "health-gate") keys.add(`health-gate: ${healthField(f.message)}`);
  }
  return [...preflightAskParts(fails).fixes, ...keys];
}

export function preflightAsks(fails: readonly PreflightFinding[]): string[] {
  const { fixes, health } = preflightAskParts(fails);
  return health.length > 0
    ? [...fixes, `clear the health gate: ${health.join(", ")}, or log a send-anyway override`]
    : fixes;
}

/**
 * One attention item per unsent draft whose send is ALREADY known to fail
 * (approveBlockers: recipients / header image / report scores). An APPROVED one
 * is critical — the send run that takes it (the next 16:07 UTC run, or for a
 * report held to its due date, that day's run) will go red on it; a pending one is
 * a warning — approving it just schedules that failure. Keyed `preflight:<reportId>`.
 * `now` places the Pacific day for the held check (injected, defaults to wall-clock).
 * PURE; same predicate the approve gate and the dashboard chip use.
 */
export function collectPreflightBlocked(
  reports: ReportRow[],
  sitesById: Map<string, WebsiteRow>,
  baseUrl: string,
  now: Date = new Date(),
): AttentionItem[] {
  const items: AttentionItem[] = [];
  const visibleSlugs = new Set(
    [...sitesById.values()].filter(isDashboardVisible).map((w) => siteSlug(w.name)),
  );
  for (const r of reports) {
    if (!r.draftReady || r.sentAt !== null || r.withdrawnAt !== null) continue;
    // The approved state rides the KEY so a pending→approved escalation with
    // unchanged blockers re-news as a fresh critical instead of diffing
    // "standing" against its old warning self.
    const state = r.approvedToSend ? "approved" : "pending";
    const site = sitesById.get(r.siteId);
    if (!site) {
      // A dangling/empty Site link is itself a send blocker (sendApprovedReports
      // fails with "Site row not found") — surface it; the empty-slug
      // dashboardUrl fallback yields the fleet root, not a broken /s/ link.
      items.push({
        key: `preflight:${r.id}:${state}`,
        kind: "preflight",
        siteName: "(unlinked site)",
        title: r.approvedToSend
          ? `Approved ${r.reportType} will fail at send — site-not-found`
          : `${r.reportType} draft can't be approved — site-not-found`,
        url: dashboardUrl(baseUrl, ""),
        severity: r.approvedToSend ? "critical" : "warning",
        metric: 1,
      });
      continue;
    }
    const fails = approveBlockers(site, r).filter((f) => f.level === "fail");
    if (fails.length === 0) continue;
    const first = fails[0]!;
    const more = fails.length > 1 ? ` (+${fails.length - 1} more)` : "";
    // #2409: a hidden row whose name slugs like a visible site's has no page of its own
    // to name: its /s/<slug> is the visible site's. Name it without that link.
    const slug = siteSlug(site.name);
    const shadowed = !isDashboardVisible(site) && visibleSlugs.has(slug);
    const where = slug && !shadowed ? ` on /s/${slug}` : "";
    // P1-117: an approved report due later is held to its due date's send (#2153).
    const then = !r.approvedToSend
      ? keepsClick(site, r, reports, now) === null
        ? `then it sends on its own up to ${sendDayLabel(lastUnattendedDay(r.dueOn!))} (an override needs your approval)`
        : "then approve"
      : heldUntilDue(r, now)
        ? `then it sends ${sendDayLabel(r.dueOn!)}`
        : "then it sends on the next run";
    items.push({
      key: `preflight:${r.id}:${state}`,
      kind: "preflight",
      siteName: site.name,
      siteId: site.id,
      title: r.approvedToSend
        ? `Approved ${r.reportType} will fail at send — ${first.check}${more}`
        : `${r.reportType} draft can't be approved — ${first.check}${more}`,
      url: shadowed ? dashboardUrl(baseUrl, "") : dashboardUrl(baseUrl, site.name),
      severity: r.approvedToSend ? "critical" : "warning",
      metric: fails.length,
      ask: `${preflightAsks(fails).join("; ")}${where}, ${then}`,
      askParts: preflightAskKeys(fails),
    });
  }
  return items;
}

export function collectDeliveryFailures(
  reports: ReportRow[],
  sitesById: Map<string, WebsiteRow>,
  baseUrl: string,
): AttentionItem[] {
  const items: AttentionItem[] = [];
  for (const r of reports) {
    if (r.deliveryStatus !== "bounced" && r.deliveryStatus !== "complained") continue;
    const site = sitesById.get(r.siteId);
    if (!site) continue; // orphan → skip rather than render a broken link
    const complained = r.deliveryStatus === "complained";
    items.push({
      key: `delivery:${r.id}`,
      kind: "delivery",
      siteName: site.name,
      title: complained ? "Spam complaint on a sent report" : "A sent report bounced",
      url: dashboardUrl(baseUrl, site.name),
      severity: complained ? "critical" : "warning",
      metric: 1,
    });
  }
  return items;
}

/** Netlify deploy states that mean the latest production build failed. */
const FAILED_DEPLOY_STATES: ReadonlySet<string> = new Set(["error", "failed", "rejected"]);

/**
 * P1-78b. One Broken item per **maintained** site whose latest production deploy
 * failed: its new content never ships. Maintained only, because a site still being
 * built often has a failed deploy (the cockpit's pre-launch mute), and the digest's
 * collectors have no mute of their own. An item, not only a card flag, so the
 * digest dates it and the triage feed gives it a row and an age. PURE.
 */
export function collectDeployAlerts(sites: WebsiteRow[], baseUrl: string): AttentionItem[] {
  const items: AttentionItem[] = [];
  for (const s of sites) {
    if (s.status !== "maintained") continue;
    const state = s.deployStatus;
    if (state === null || !FAILED_DEPLOY_STATES.has(state.toLowerCase())) continue;
    items.push({
      key: `deploy:${s.id}`,
      kind: "deploy",
      siteName: s.name,
      title: `latest production deploy ${state}`,
      url: dashboardUrl(baseUrl, s.name),
      severity: "warning",
      metric: 1,
    });
  }
  return items;
}

/**
 * One attention item per site carrying failing Renovate PRs, read from the
 * slice-2a-persisted `renovateFailingCis` field (the nightly github-signals sweep
 * populates it). PURE. Keyed `renovate:<siteId>` so the digest and the cockpit
 * share one diff key. `metric` is the count (a rising count diffs WORSE); severity
 * `warning`. Null/0 → skipped. A site whose `githubSignalsAt` is >3 days stale (or
 * null) is ALSO skipped — a repo that stopped being swept must not show a phantom
 * count forever (`now` injected, defaults to wall-clock).
 */
export function collectRenovateAlerts(
  sites: WebsiteRow[],
  baseUrl: string,
  now: Date = new Date(),
): AttentionItem[] {
  const items: AttentionItem[] = [];
  for (const s of sites) {
    if (gitHubSignalsStale(s.githubSignalsAt, now)) continue;
    const n = s.renovateFailingCis ?? 0;
    if (n <= 0) continue;
    items.push({
      key: `renovate:${s.id}`,
      kind: "renovate",
      siteName: s.name,
      title: `${n} Renovate ${n === 1 ? "PR" : "PRs"} failing CI`,
      url: dashboardUrl(baseUrl, s.name),
      severity: "warning",
      metric: n,
    });
  }
  return items;
}

/**
 * One attention item per site whose persisted default-branch CI rollup is
 * `failing` (slice 2a). PURE. `metric` 1 (binary); severity `warning`. Any other
 * state (passing/pending/none) or null is skipped. A site whose `githubSignalsAt`
 * is >3 days stale (or null) is ALSO skipped — a repo that stopped being swept must
 * not show a phantom 🔴 forever (`now` injected, defaults to wall-clock).
 */
export function collectCiAlerts(
  sites: WebsiteRow[],
  baseUrl: string,
  now: Date = new Date(),
): AttentionItem[] {
  const items: AttentionItem[] = [];
  for (const s of sites) {
    if (gitHubSignalsStale(s.githubSignalsAt, now)) continue;
    if (s.defaultBranchCi !== "failing") continue;
    items.push({
      key: `ci:${s.id}`,
      kind: "ci",
      siteName: s.name,
      title: "Default-branch CI failing",
      url: dashboardUrl(baseUrl, s.name),
      severity: "warning",
      metric: 1,
    });
  }
  return items;
}

/**
 * O02-11. The two collectors above skip a row whose GitHub sweep is stale, so three
 * days after the sweep stops both alerts vanish and the digest reads cleaner. One
 * fleet item, `github-signals-stale`, says so, on the pattern of `url-probe-stale`:
 * `metric` is the count of stale rows, and a never-swept row counts only while no row
 * is fresh (a site added since the last sweep is not an outage, and neither is one repo whose
 * probe has never worked, which this item therefore does not name). Scope is what the
 * sweep covers: a non-archived row with a repo. PURE.
 */
export function collectGitHubSignalsStale(
  sites: WebsiteRow[],
  baseUrl: string,
  now: Date = new Date(),
): AttentionItem[] {
  const covered = sites.filter((s) => !isArchivedStatus(s.status) && s.gitRepo);
  const behind = covered.filter((s) => gitHubSignalsStale(s.githubSignalsAt, now));
  const anyFresh = behind.length < covered.length;
  const stale = behind.filter((s) => s.githubSignalsAt !== null || !anyFresh).length;
  if (stale === 0) return [];
  return [
    {
      key: GITHUB_SIGNALS_STALE_KEY,
      kind: "github-signals",
      siteName: "(fleet)",
      title: `GitHub sweep is over ${GITHUB_SIGNALS_STALE_DAYS} days old or has never run on ${stale} of ${covered.length} repos, so failing Renovate PRs and default-branch CI are not shown for them — check fleet-lighthouse's "Sweep GitHub signals to Turso" step`,
      url: `${baseUrl.replace(/\/$/, "")}${TRIAGE_PATH}`,
      severity: "warning",
      metric: stale,
    },
  ];
}

/**
 * A soft-fail older than this is no longer a trustworthy CURRENT signal. Drafting
 * self-clears `analyticsSoftFailAt` on the next clean enrichment, so a non-null
 * value normally means "errored on the most recent draft and hasn't recovered" —
 * but a site that stopped being drafted (freq→None, deprecated) would otherwise
 * show a phantom forever. 45 days covers a monthly cadence + margin; older drops.
 */
const ANALYTICS_SOFT_FAIL_STALE_DAYS = 45;

/**
 * One attention item per site whose last draft's GA/Search enrichment ERRORED, read
 * from the `analyticsSoftFailAt` timestamp (drafting sets it on a soft-fail, clears
 * it on a clean enrichment). PURE. Keyed `analytics:<siteId>` so the digest and the
 * cockpit share one diff key; `metric` 1 (binary), severity `warning`. A null
 * timestamp (clean, or the operator-added `Analytics soft-fail at` column absent) is
 * skipped, as is one staler than {@link ANALYTICS_SOFT_FAIL_STALE_DAYS}. On a
 * FLEET-WIDE subject outage many sites surface this at once — that breadth IS the
 * signal here; the report cron additionally emails a single concise fleet-wide alert
 * (see `assessAnalyticsAlert`). `now` injected, defaults to wall-clock.
 */
/** A form-e2e run older than this can't confirm the CURRENT widget state. The run
 *  is nightly, so 3 days (mirrors GITHUB_SIGNALS_STALE_DAYS) tolerates a weekend of
 *  runner flakes without letting a months-old verdict drive an alarm. */
const TURNSTILE_WIDGET_STALE_DAYS = 3;

/**
 * One CRITICAL attention item per site with `Require Turnstile` ON whose Turnstile
 * widget is known BROKEN (`turnstileWidget === "fail"`, fresh per
 * {@link TURNSTILE_WIDGET_STALE_DAYS}). That combination silently buckets 100% of the
 * site's real leads (token-less submissions escalate to spam_auto with notify skipped),
 * so the operator's inbox just goes quiet. PURE. Keyed `turnstile:<siteId>`. Because
 * this is an AttentionItem it rides assignTier's items short-circuit, which sits ABOVE
 * the accepted-watch mute loop — an accept key can never silence it. A null verdict,
 * a stale sweep, or a "fail" with no form-e2e stamp (#1710) is NOT alarmed here;
 * assignTier raises those as an acceptable "can't verify" watch instead. `now`
 * injected, defaults to wall-clock.
 */
export function collectTurnstileGuardrailAlerts(
  sites: WebsiteRow[],
  baseUrl: string,
  now: Date = new Date(),
): AttentionItem[] {
  const items: AttentionItem[] = [];
  for (const s of sites) {
    if (!s.requireTurnstile || s.turnstileWidget !== "fail") continue;
    // The stamp of the audit that OWNS the verdict, not function-health's.
    // `form-e2e` took ownership of `turnstileWidget` (#689) because only it opens
    // a browser on the real widget; function-health merely re-stamped its own
    // clock at 08:00 whether or not anything had looked at Turnstile, so gating on
    // it would age a verdict against a timer that never stops — freezing a stale
    // "fail" into a red that pages every morning and can never be muted. Verdict
    // and stamp are now written in the SAME FieldSet (`formE2eFields`), so they
    // always move together; `turnstile-freshness.test.ts` pins that coupling.
    const at = s.formE2eCheckedAt;
    // No stamp: no form-e2e run wrote this "fail", so it is a function-health
    // legacy value, as unverified as a stale one (#1710). Since #1706 an
    // unreadable /health keeps the stored verdict, so alarming here would page
    // every morning, un-mutably, for a site whose /health never reads.
    if (at === null) continue;
    const ageMs = now.getTime() - Date.parse(at);
    // Parseable and beyond the window → stale, downgraded to assignTier's watch.
    // Unparseable (NaN) keeps the item — never silently drop a real failure.
    if (Number.isFinite(ageMs) && ageMs > TURNSTILE_WIDGET_STALE_DAYS * MS_PER_DAY) continue;
    items.push({
      key: `turnstile:${s.id}`,
      kind: "turnstile",
      siteName: s.name,
      // Sensor-neutral, and it has to be: the verdict now has TWO fail arms and the
      // row carries no discriminator. Naming /health sent the operator to Netlify to
      // check a `PUBLIC_TURNSTILE_SITE_KEY` that is correctly set — because on the
      // only site that can raise this alarm (Require Turnstile presupposes the key)
      // the reachable arm is the OTHER one: a browser seeing 110200, i.e. the
      // hostname missing from the Cloudflare widget's allowlist. Both causes are
      // named so the runbook fix is the obvious next step.
      title:
        "Require Turnstile is ON but no working widget was found (no sitekey, or the " +
        "hostname is not on the Cloudflare widget's allowlist) — real leads are being auto-bucketed",
      url: dashboardUrl(baseUrl, s.name),
      severity: "critical",
      metric: 1,
    });
  }
  return items;
}

/** Bounced lead notifications inside the window before a site alarms. One bounce can
 *  be a transient greylist/full-mailbox blip; a repeat says the point-of-contact
 *  address itself is bad (the Espada mode: apm@ bounced 4 of 8 with nothing alarming). */
export const NOTIFY_BOUNCE_THRESHOLD = 2;

/** Window (days) the bounce count covers. Two weeks: long enough that a low-volume
 *  site's second bounce still lands in the same window as its first, short enough
 *  that a long-fixed address doesn't alarm forever (bounced rows never self-clear —
 *  the alarm ages out as bounced submissions leave the window). */
export const NOTIFY_BOUNCE_WINDOW_DAYS = 14;

/**
 * One CRITICAL attention item per site with >= {@link NOTIFY_BOUNCE_THRESHOLD} bounced
 * lead notifications in the last {@link NOTIFY_BOUNCE_WINDOW_DAYS} days — leads are
 * being captured but silently never reach the client, which is worse than no form at
 * all (notifyStatus "sent" only means Resend accepted the email; the resend-webhook
 * flips it to "bounced" when Resend later reports the failure, 2026-07-16). PURE:
 * takes the pre-fetched per-site counts (`countNotifyBouncedBySite`, keyed by the
 * Websites record id). Keyed `notify-bounce:<siteId>` so the digest and the cockpit
 * share one diff key; `metric` is the bounce count (a rising count diffs WORSE).
 * A site absent from the map (or below threshold) is skipped, as is a count for a
 * site id not in `sites` (orphan → never render a broken link).
 *
 * A notification that never sent at all (`failed`) is a second item of the same kind,
 * `notify-failed:<siteId>:<newest lead's time>`, from one lead up, until it is acknowledged.
 */
export function collectNotifyBounceAlerts(
  sites: WebsiteRow[],
  bouncedBySite: ReadonlyMap<string, NotifyBounceCounts>,
  baseUrl: string,
): AttentionItem[] {
  const items: AttentionItem[] = [];
  for (const s of sites) {
    const counts = bouncedBySite.get(s.id);
    // Before the threshold below: one failed send is a lead nobody was told about,
    // not a blip, so it alarms at one and at any age.
    const failed = counts?.failed;
    if (failed) {
      const [leads, them] = failed.n === 1 ? ["1 lead", "it"] : [`${failed.n} leads`, "them"];
      const noOne = hasUnroutedLeads(s)
        ? `; the site has no Point of Contact to email, so set one`
        : "";
      items.push({
        // The newest lead's time is in the key so the next failure is a new item:
        // on the count alone, one acknowledged and another failing before the next
        // digest reads as unchanged, and the digest is not sent.
        key: `notify-failed:${s.id}:${failed.latest}`,
        kind: "notify-bounce",
        siteName: s.name,
        title: `${leads} came in but the email about ${them} failed, so nobody may know — read ${them} on the site page, then acknowledge ${them}${noOne}`,
        url: dashboardUrl(baseUrl, s.name),
        severity: "critical",
        metric: failed.n,
      });
    }
    const n = counts?.total ?? 0;
    if (n < NOTIFY_BOUNCE_THRESHOLD) continue;
    // #783. ONE permanent bounce is enough to keep accusing the address: Resend
    // said the mailbox itself is bad, and that outranks any number of transient
    // refusals alongside it. With none, the address is not the suspect — the
    // receiving server refused our CONTENT, which is what happened to Espada,
    // and "check the point-of-contact address" sent the operator to inspect the
    // one thing that was working.
    //
    // An UNCLASSIFIED count (every row written before migration 0018, and every
    // complaint) takes the filter wording too. That is the safe direction: the
    // old title asserted a dead address on no evidence at all.
    const addressIsSuspect = (counts?.permanent ?? 0) > 0;
    items.push({
      key: `notify-bounce:${s.id}`,
      kind: "notify-bounce",
      siteName: s.name,
      title: addressIsSuspect
        ? `${n} lead notifications bounced (${NOTIFY_BOUNCE_WINDOW_DAYS}d) — check the point-of-contact address`
        : `${n} lead notifications bounced (${NOTIFY_BOUNCE_WINDOW_DAYS}d) — the client's mail filter is rejecting them; acknowledge them on the site page if the address is fine`,
      url: dashboardUrl(baseUrl, s.name),
      // Critical either way: severity is about the LEAD, which reached nobody in
      // both cases. Only the instruction changes.
      severity: "critical",
      metric: n,
    });
  }
  return items;
}

/**
 * One CRITICAL attention item per slug holding unreplayed dead-letter rows —
 * leads that were captured but never placed (#645).
 *
 * CRITICAL at a single row, unlike notify-bounce's threshold of 2. A bounce may
 * be a greylist blip; a dead letter is by construction a lead that reached
 * nobody, and post-flip the commonest way to get one is a site whose Turso row
 * is missing — the fleet's only silent, permanent lead-loser.
 *
 * Keyed `deadletter:<slug>` because the queue is keyed by slug and the worst case
 * is precisely a slug that resolves to no site. Such a slug is NOT dropped: it
 * gets the `(unknown site: …)` pseudo-name (the `(unlinked site)` precedent above)
 * and no `url`, since `/s/<slug>` would 404. `metric` is the row count, so a
 * growing queue diffs WORSE. PURE: takes pre-fetched counts
 * (`countUnreplayedDeadLettersBySlug`); slug-ordered for a stable digest.
 *
 * OD 87 (2026-10-20): a slug that resolves to a site carries its oldest unreplayed
 * row's `received_at` (`oldestUnreplayedDeadLetterBySlug`), and markWaiting holds it
 * for two replay cycles from then. A slug that resolves to no site never carries
 * one, because replay cannot place it: it alarms at once. Neither does a known slug
 * missing from `oldestBySlug` (a failed read), since missing data never mutes.
 */
export function collectDeadLetterAlerts(
  sites: WebsiteRow[],
  unreplayedBySlug: ReadonlyMap<string, number>,
  baseUrl: string,
  oldestBySlug: ReadonlyMap<string, string> = new Map(),
): AttentionItem[] {
  const bySlug = new Map<string, WebsiteRow>();
  for (const s of sites) {
    const slug = siteSlug(s.name);
    if (slug) bySlug.set(slug, s);
  }
  const items: AttentionItem[] = [];
  for (const slug of [...unreplayedBySlug.keys()].sort()) {
    const n = unreplayedBySlug.get(slug) ?? 0;
    if (n < 1) continue;
    const site = bySlug.get(slug);
    const noun = n === 1 ? "lead" : "leads";
    const oldest = site ? oldestBySlug.get(slug) : undefined;
    items.push({
      key: `deadletter:${slug}`,
      kind: "deadletter",
      siteName: site ? site.name : `(unknown site: ${slug})`,
      title: site
        ? `${n} ${noun} dead-lettered and not yet replayed — run \`db replay-deadletters\``
        : `${n} ${noun} dead-lettered for '${slug}', which resolves to NO fleet site — leads are being dropped; run \`ensure-site ${slug}\` then \`db replay-deadletters\``,
      // No link for an unresolvable slug: /s/<slug> would 404, and the
      // collectors' own rule is never to render a broken link.
      ...(site ? { url: dashboardUrl(baseUrl, site.name) } : {}),
      ...(oldest !== undefined ? { oldestReceivedAt: oldest } : {}),
      severity: "critical",
      metric: n,
    });
  }
  return items;
}

export function collectAnalyticsFailures(
  sites: WebsiteRow[],
  baseUrl: string,
  now: Date = new Date(),
): AttentionItem[] {
  const items: AttentionItem[] = [];
  for (const s of sites) {
    const at = s.analyticsSoftFailAt;
    if (at === null) continue;
    const ageMs = now.getTime() - Date.parse(at);
    // Unparseable timestamp (NaN) → keep the item (don't silently drop a real failure
    // on a parse glitch); only a parseable, beyond-window age is skipped as stale.
    if (Number.isFinite(ageMs) && ageMs > ANALYTICS_SOFT_FAIL_STALE_DAYS * MS_PER_DAY) continue;
    items.push({
      key: `analytics:${s.id}`,
      kind: "analytics",
      siteName: s.name,
      title: "GA/Search enrichment failing (analytics blank)",
      url: dashboardUrl(baseUrl, s.name),
      severity: "warning",
      metric: 1,
    });
  }
  return items;
}

/** How current a `fail` / `unknown` must be to still CLAIM the fleet's present
 *  state. The sweep is nightly, so 3 days (mirrors GITHUB_SIGNALS_STALE_DAYS)
 *  tolerates a weekend of runner flakes without letting a months-old finding drive
 *  a "models diverge right now" alarm. Past it the finding does not vanish — it
 *  converts to the staleness item below, which claims nothing about the models. */
const PRISMIC_DRIFT_STALE_DAYS = 3;

/** How long a `pass` may go unrefreshed before it is treated as unverified.
 *
 *  Deliberately LONGER than the currency window, and the asymmetry is the point.
 *  An old `fail` stops being reported as CURRENT drift at 3 days because it may
 *  already be fixed. An old `pass` is a green claim nobody has re-established, and
 *  escalating that at 3 days would light up the WHOLE fleet after a long weekend of
 *  runner flakes — the noise that gets a real alarm muted. A week is the interval
 *  over which a silently-dead nightly actually matters. */
const PRISMIC_STALE_PASS_DAYS = 7;

/**
 * True when the nightly `prismic-models --fleet turso` sweep is EXPECTED to
 * cover this site. Mirrors the fleet inventory's own filter (src/inventory/
 * select.ts): live `maintained` sites (active, not pre-launch) that carry a
 * `url` AND a Name that yields a slug. Deliberately duplicated rather than
 * imported — the inventory builds `Site` objects and needs a workdir; this is a
 * pure predicate over a row — but the two must stay in step: widen the inventory
 * and widen this. That is no longer left to memory: every shape of row is put
 * through BOTH implementations by tests/alerts/prismic-sweep-scope.test.ts, which
 * goes red the moment they diverge.
 *
 * THE SLUG CLAUSE IS NOT COSMETIC, and it was the first drift this pair produced.
 * The inventory drops an empty-slug row (`siteSlug(name) === ""`) with a warning,
 * because such a row can neither form a checkout path nor be matched back to its
 * Websites row on write-back — and `writeSweep` joins by that same slug,
 * so even a verdict computed for it could never land. Without this clause a live
 * site named in a script with no `[a-z0-9]` (or with an empty Name) was covered
 * here and swept nowhere: the permanent, un-ackable morning email this predicate
 * exists to prevent, produced by the predicate itself.
 *
 * Only the STALENESS escalation consults it. A `fail`/`unknown` is a verdict some
 * run actually established and is reported wherever it came from; the staleness
 * item is an alarm invented FROM AN ABSENCE, and an absence is only wrong where a
 * sweep was owed. A deprecated site that left the inventory would otherwise carry
 * a frozen `pass` into the digest every morning forever — un-ackable (attention
 * items sit above the accepted-watch mute) and unfixable except by hand-clearing
 * the verdict cell.
 */
function prismicSweepCovers(s: WebsiteRow): boolean {
  return (
    s.status !== null &&
    ACTIVE_STATUSES.has(s.status) &&
    !isPreLaunch(s.status) &&
    s.url.length > 0 &&
    siteSlug(s.name).length > 0
  );
}

/**
 * One item per site whose nightly Prismic model verdict needs a human, from the
 * `prismic-models --fleet --write-back` sweep. PURE (`now` injected).
 *
 * The verdict is THREE-valued plus blank, and each state gets its own key so the
 * digest's snapshot diff (keyed on `key`) can never let one condition stand in for
 * another — a site sliding from drift to "couldn't check" re-news as NEW rather
 * than diffing "standing" against the drift it replaced (both carry `metric` 1):
 *
 *   - `fail`, fresh    → `prismic-drift:<siteId>`   — repo and Prismic diverge.
 *   - `unknown`, fresh → `prismic-unknown:<siteId>` — the check RAN AND COULD NOT
 *     ANSWER (unreadable checkout, dead write token, unreachable Prismic). Its own
 *     wording, because reporting a dead token as "models diverge" sends the
 *     operator to fix a model when the job is to fix a secret.
 *   - any verdict nobody has re-established → `prismic-stale:<siteId>` — a `pass`
 *     older than {@link PRISMIC_STALE_PASS_DAYS} (or undateable), or a `fail` /
 *     `unknown` older than {@link PRISMIC_DRIFT_STALE_DAYS}. A stale verdict is
 *     never silence: dropping it would make "nobody could evaluate this" read
 *     exactly like "this is fine", which is the failure this whole column exists
 *     to close. Gated by {@link prismicSweepCovers}.
 *   - blank (never swept, or not a Prismic site) → nothing, at any age. There is
 *     no claim to un-verify.
 *
 * A `pass` inside its window is the ONLY silent verdict. At most one item per site
 * — the verdict cell holds one state at a time.
 *
 * `warning`, not `critical`: on the cockpit ANY item already tiers the site 🔴, so
 * severity buys only (a) piercing the pre-launch mute and (b) sorting first in the
 * needs-you feed. `critical` is reserved for the guardrails that are actively
 * losing leads or breaking a live page (Turnstile, notify-bounce, delivery); a
 * model that drifted — or a check that could not run — is neither, and piercing
 * the pre-launch mute would alarm on exactly the sites the sweep excludes by
 * design.
 */
/**
 * Is an operator's acceptance of a known divergence still in force?
 *
 * Every uncertain answer is `false` — an absent, blank or unparseable cell leaves
 * the alarm ringing. The asymmetry is the point: a mistyped date costing one noisy
 * item is recoverable, and a mistyped date silently muting a live finding is the
 * exact failure this column was built to close. The boundary belongs to the alarm
 * too: an ack "until 09:00" has nothing left to say at 09:00.
 */
export function prismicAckIsLive(ackUntil: string | null, now: Date): boolean {
  if (ackUntil === null || ackUntil.trim() === "") return false;
  const until = Date.parse(ackUntil);
  if (!Number.isFinite(until)) return false;
  return until > now.getTime();
}

/**
 * How the operator sets an ack: the expiry, and the drift report as it reads
 * right now, copied in one statement so the two cannot disagree. The report
 * lives in `site_health`, the ack in `sites`. Bind the expiry (ISO date or
 * timestamp) and the site's Name. `docs/runbooks/continuity.md` carries this
 * text verbatim, and a test runs it against a migrated schema.
 */
export const PRISMIC_ACK_UPDATE_SQL =
  "UPDATE sites SET prismic_ack_until = ?, prismic_ack_drift = (SELECT prismic_models_drift FROM site_health WHERE site_health.site_id = sites.id) WHERE name = ?";

/** A drift report as a comparable identity: line endings and the blank space
 *  around the whole report are not part of the finding. */
const driftIdentity = (report: string): string => report.replace(/\r\n?/g, "\n").trim();

/**
 * Does a live ack accept THIS `fail` — the report the operator reviewed, and not
 * a later finding on the same site (#1608)? The whole report is the identity.
 * Matching line by line would mute a dropped field whose line also appears under
 * another model in the acked text; the report's lines are not self-describing.
 * A changed report rings, including one that only lost a line: the operator
 * re-acks with {@link PRISMIC_ACK_UPDATE_SQL}, and a noisy item is the
 * recoverable direction.
 *
 * A report cut at the storage cap is identified by the SHA-256 its truncation
 * notice carries. A cut report from before that notice carried one cannot say
 * what was past the cut, so an ack of it covers nothing.
 */
export function prismicAckCovers(
  site: Pick<
    WebsiteRow,
    "prismicAckUntil" | "prismicAckDrift" | "prismicModelsDrift" | "prismicAckNamesReport"
  >,
  now: Date,
): boolean {
  if (!prismicAckIsLive(site.prismicAckUntil, now)) return false;
  return site.prismicAckNamesReport ?? prismicAckNamesReport(site);
}

/**
 * The text half of {@link prismicAckCovers}: is the acked report tonight's report?
 * It does not depend on the clock, so the cockpit snapshot computes it on the
 * server and sends the answer instead of the acked text (#1679); the expiry is
 * still checked wherever the row is read.
 */
export function prismicAckNamesReport(
  site: Pick<WebsiteRow, "prismicAckDrift" | "prismicModelsDrift">,
): boolean {
  const acked = site.prismicAckDrift === null ? "" : driftIdentity(site.prismicAckDrift);
  if (acked === "") return false;
  if (acked.includes("…[truncated:") && !/\(sha256 [0-9a-f]{64}\)/.test(acked)) return false;
  return site.prismicModelsDrift !== null && driftIdentity(site.prismicModelsDrift) === acked;
}

export function collectPrismicDriftAlerts(
  sites: WebsiteRow[],
  baseUrl: string,
  now: Date = new Date(),
): AttentionItem[] {
  const items: AttentionItem[] = [];
  for (const s of sites) {
    const verdict = s.prismicModels;
    if (verdict === null) continue;

    const at = s.prismicModelsCheckedAt;
    // +Infinity when there is no timestamp, NaN when it won't parse — both mean
    // "the age of this answer is unknowable", which the two verdict families read
    // in OPPOSITE directions on purpose (see `unverified`).
    const ageMs = at === null ? Number.POSITIVE_INFINITY : now.getTime() - Date.parse(at);
    const ageKnown = Number.isFinite(ageMs);
    const windowDays = verdict === "pass" ? PRISMIC_STALE_PASS_DAYS : PRISMIC_DRIFT_STALE_DAYS;
    // An undateable `pass` is unverified — a green claim nobody can date is not a
    // green claim. An undateable `fail`/`unknown` is NOT downgraded: never silently
    // drop a real finding over a parse glitch.
    const unverified = ageKnown ? ageMs > windowDays * MS_PER_DAY : verdict === "pass";

    if (unverified) {
      if (!prismicSweepCovers(s)) continue;
      items.push({
        key: `prismic-stale:${s.id}`,
        kind: "prismic-drift",
        siteName: s.name,
        title: `Prismic model check has not run recently — the last verdict ("${verdict}") is unverified`,
        url: dashboardUrl(baseUrl, s.name),
        severity: "warning",
        metric: 1,
      });
      continue;
    }

    if (verdict === "pass") continue;

    const first = s.prismicModelsDrift
      ?.split("\n")
      .find((l) => l.trim() !== "")
      ?.trim();
    if (verdict === "unknown") {
      items.push({
        key: `prismic-unknown:${s.id}`,
        kind: "prismic-drift",
        siteName: s.name,
        title: first
          ? `Prismic model check could not run — ${first}`
          : "Prismic model check could not run",
        url: dashboardUrl(baseUrl, s.name),
        severity: "warning",
        metric: 1,
      });
      continue;
    }

    // The operator has reviewed THIS divergence and accepted it until a date they
    // set — see `WebsiteRow.prismicAckUntil`. Reached only on `fail`: the `unknown`
    // and staleness branches above have already returned, so an ack can never mute
    // "the check could not run" or "nobody has re-established this". And only this
    // report: a new finding on an acked site rings (#1608).
    if (prismicAckCovers(s, now)) continue;

    items.push({
      key: `prismic-drift:${s.id}`,
      kind: "prismic-drift",
      siteName: s.name,
      title: first
        ? `Prismic models diverge from the repo — ${first}`
        : "Prismic models diverge from the repo",
      url: dashboardUrl(baseUrl, s.name),
      severity: "warning",
      metric: 1,
    });
  }
  return items;
}

export const SEARCH_CONSOLE_STALE_KEY = "search-console-stale";

/**
 * #1339. The nightly Search Console re-check is `continue-on-error` and writes nothing when
 * its control misreads, so a rotated GA key leaves every `no-property` site standing with no
 * red. One fleet item says so, on the pattern of `github-signals-stale`. Scope is the
 * re-check's own: a maintained `no-property` row with a readable stamp, still enrolled in
 * Search Console (the re-check skips an opted-out row and never stamps it again). It stamps
 * every other row unless its lookup soft-fails, so one row behind the rest is said too. PURE.
 */
export function collectSearchConsoleStale(
  sites: WebsiteRow[],
  baseUrl: string,
  now: Date = new Date(),
): AttentionItem[] {
  const ages = sites
    .filter(
      (s) =>
        s.status === "maintained" && s.searchConsoleOutcome === "no-property" && searchEnrolled(s),
    )
    .map((s) => now.getTime() - Date.parse(s.searchConsoleCheckedAt ?? ""))
    .filter((ms) => Number.isFinite(ms));
  const stale = ages.filter((ms) => ms > SEARCH_CONSOLE_STALE_DAYS * MS_PER_DAY).length;
  if (stale === 0) return [];
  return [
    {
      key: SEARCH_CONSOLE_STALE_KEY,
      kind: "analytics",
      siteName: "(fleet)",
      title: `Search Console re-check has not written in ${SEARCH_CONSOLE_STALE_DAYS} days for ${stale} of ${ages.length} sites with no property, so a property granted since would not show — check fleet-lighthouse's "Re-check Search Console no-property sites to Turso" step`,
      url: `${baseUrl.replace(/\/$/, "")}${TRIAGE_PATH}`,
      severity: "warning",
      metric: stale,
    },
  ];
}

/** The `Accepted Watch Conditions` token that mutes a fresh `url_resolves = 'fail'`
 *  (#912): the operator knows this row's url is not deployed yet. It mutes ONLY the
 *  failure; a stale probe stamp is never muted by it, so the check stays two-sided. */
export const URL_NOT_DEPLOYED = "url not deployed";
export const URL_NOT_DEPLOYED_KEYS: [string, ...string[]] = [URL_NOT_DEPLOYED, "url-not-deployed"];

/** How old a `roster-urls` stamp may be before the verdict stops claiming the
 *  present. The probe is nightly and `continue-on-error`, and a control misread
 *  writes nothing, so an aging stamp is the only trace of a probe that stopped. 3
 *  days mirrors GITHUB_SIGNALS_STALE_DAYS: a weekend of runner flakes is tolerated. */
export const URL_PROBE_STALE_DAYS = 3;

/** Is a `roster-urls` stamp current? A null or unparseable stamp is not: no probe
 *  run vouches for the verdict beside it. A future stamp is. */
export function urlProbeFresh(checkedAt: string | null, now: Date): boolean {
  if (checkedAt === null) return false;
  const ageMs = now.getTime() - Date.parse(checkedAt);
  return Number.isFinite(ageMs) && ageMs <= URL_PROBE_STALE_DAYS * MS_PER_DAY;
}

/**
 * The roster-url surface (#912, PR 2) over the `roster-urls` verdict PR 1 stores.
 * PURE (`now` injected). Scope is every NON-ARCHIVED row, the same set the probe
 * stamps: a `building` row pointing at nothing has no cockpit card, so the digest
 * is where it surfaces.
 *
 *   - fresh `fail`, not accepted → `url-unresolved:<siteId>`, naming the url and the
 *     status. One key per site whatever the status wording, so a 404 turning into a
 *     DNS error does not re-mail as a new finding.
 *   - a stamp that is null, unparseable or older than {@link URL_PROBE_STALE_DAYS}
 *     → counted into ONE fleet item, `url-probe-stale`, whose `metric` is the count.
 *     The probe stamps every non-archived row on every outcome, so a stale stamp
 *     means the probe did not reach the row. A dead nightly stales the whole fleet
 *     at once; one item says that once instead of thirty times. A stale `fail` is
 *     not reported as a current failure (it may be fixed) but it is never silent.
 *
 * The accept key mutes only the fresh `fail` branch; an accepted row still counts
 * toward staleness.
 *
 * A never-stamped row counts only while no row in the fleet is fresh. A site added
 * after the day's probe would otherwise mail "the probe is behind" about a probe
 * that is working; a probe that has never run, or has stopped, leaves no fresh row,
 * so it is still caught. The cost: a single row the probe keeps failing to stamp
 * while stamping the rest is not caught here. A known failure whose
 * stamp goes stale leaves the digest, so if the probe comes back and it still
 * fails it mails again as new: the operator hears once more about a failure that
 * outlived a probe outage, which is the same trade `prismic-stale:` makes.
 */
export function collectUrlResolveAlerts(
  sites: WebsiteRow[],
  baseUrl: string,
  now: Date = new Date(),
): AttentionItem[] {
  const items: AttentionItem[] = [];
  let covered = 0;
  let never = 0;
  let aged = 0;
  let unreadable = 0;
  let anyFresh = false;
  for (const s of sites) {
    if (isArchivedStatus(s.status)) continue;
    covered++;
    if (!urlProbeFresh(s.urlCheckedAt, now)) {
      if (s.urlCheckedAt === null) never++;
      else if (Number.isFinite(Date.parse(s.urlCheckedAt))) aged++;
      else unreadable++;
      continue;
    }
    anyFresh = true;
    if (s.urlResolves !== "fail") continue;
    const accepted = new Set(s.acceptedWatchConditions.map((c) => c.trim().toLowerCase()));
    if (URL_NOT_DEPLOYED_KEYS.some((k) => accepted.has(k))) continue;
    items.push({
      key: `url-unresolved:${s.id}`,
      kind: "url",
      siteName: s.name,
      title: `Roster url ${s.url.trim()} does not resolve (${s.urlStatus ?? "no status"}) — fix the url, or accept "${URL_NOT_DEPLOYED}"`,
      url: dashboardUrl(baseUrl, s.name),
      severity: "warning",
      metric: 1,
    });
  }
  if (anyFresh) never = 0;
  const stale = never + aged + unreadable;
  if (stale > 0) {
    const parts = [
      ...(never > 0 ? [`${never} never checked`] : []),
      ...(aged > 0 ? [`${aged} not checked in ${URL_PROBE_STALE_DAYS} days`] : []),
      ...(unreadable > 0 ? [`${unreadable} with an unreadable stamp`] : []),
    ];
    items.push({
      key: "url-probe-stale",
      kind: "url",
      siteName: "(fleet)",
      title: `Roster url probe is behind on ${stale} of ${covered} non-archived rows (${parts.join(", ")}) — check fleet-lighthouse's "Probe roster urls to Turso" step`,
      url: `${baseUrl.replace(/\/$/, "")}${TRIAGE_PATH}`,
      severity: "warning",
      metric: stale,
    });
  }
  return items;
}
