// src/alerts/attention.ts
//
// The dependency-free attention/digest CONTRACT. These were defined in
// `src/reports/digest.ts` (a renderer/IO module that itself imports from
// `src/alerts/*`), while `digest-collectors.ts` and `digest-state.ts` imported
// `AttentionItem` back from `digest.ts` — an import cycle. Lifting the pure type
// definitions here (this module imports only the leaf `ReportType`) lets both the
// digest renderer AND the alerts collectors depend on the contract, not on each
// other. Types-only — no runtime, no output change.
import type { ReportType } from "../reports/types.js";
import type { Level } from "./ladder.js";

/** One report awaiting the operator's "yes" — site, type, period, and a link to its
 *  dashboard page (the digest LINKS to the dashboard; it never carries the approve action,
 *  because email scanners pre-fetch links and would trip accidental approvals). */
export type ReadyItem = {
  siteName: string;
  reportType: ReportType;
  /** "YYYY-MM" — the Period key from the Reports row. */
  period: string;
  /** Absolute URL to /s/<slug> on the dashboard. */
  dashboardUrl: string;
  ageDays?: number;
  /** #2157: the nightly took this report's approval back to move its due date
   *  (both `YYYY-MM-DD`). `finished` is false while the row is still on the
   *  old date: the re-render or its write did not land. */
  dueMoved?: {
    from: string;
    to: string;
    finished: boolean;
    /** #2225: nobody had approved it, so no approval was taken back. */
    neverApproved?: true;
  };
  /** R19: when it sends without a click (`sendsOnItsOwn`); absent when it waits for one. */
  sendsOnItsOwn?: string;
  /** R19: only a blocker holds it, so clearing that is the ask, not a yes. */
  blockedOnly?: true;
};

/** Severity of a "Needs attention" entry. `critical` sorts above `warning`. */
export type AttentionSeverity = "critical" | "warning";

/** Set by `diffAttention` before render: how this item changed since the prior digest. */
export type AttentionStatus = "new" | "worse" | "standing";

/**
 * One "Needs attention" entry. The M5 SEAM, now carrying the fields the hybrid
 * snapshot needs: a stable `key` for diffing, a `metric` for NEW/WORSE comparison,
 * a `severity` for ordering, and `siteName` for the (component-3) grouped render.
 * For now `attentionSection` still renders each item flat by `title`/`url`.
 */
export type AttentionItem = {
  /** Stable identity for diffing: `vuln:<siteId>`, `delivery:<reportId>`. */
  key: string;
  kind:
    | "vuln"
    | "delivery"
    | "renovate"
    | "lighthouse"
    | "ci"
    | "analytics"
    | "preflight"
    | "turnstile"
    | "notify-bounce"
    /** #645. Leads captured by the dead-letter because their site could not be
     *  placed — a store outage during the lookup, or (since #645) a slug with no
     *  Turso row at all. Until this kind existed a dropped lead had NO alarm
     *  anywhere: the queue could fill and nothing said so. Keyed by SLUG, not by
     *  site id, because the whole point of the worst case is that the slug
     *  resolves to no site. */
    | "deadletter"
    /** The nightly Prismic model sweep. THREE item flavors share this kind —
     *  `prismic-drift:` (repo and Prismic diverge), `prismic-unknown:` (the check
     *  ran and could not answer), `prismic-stale:` (nobody has re-established the
     *  last verdict). One `kind` because they are one signal on the cards and the
     *  client filter; three KEYS because they are three different conditions and a
     *  diff on one must never stand in for another. */
    | "prismic-drift"
    /** #912. The nightly `roster-urls` probe: `url-unresolved:<siteId>` for a fresh
     *  `fail`, and one fleet-wide `url-probe-stale` when stamps age out. */
    | "url"
    /** O02-11. One fleet-wide `github-signals-stale`: the GitHub sweep has aged out,
     *  so the Renovate and default-branch CI items are missing, not clean. */
    | "github-signals"
    /** P1-78b. A maintained site's latest production deploy failed: new content
     *  never ships. An item (not only a card flag) so it is dated and mailed. */
    | "deploy"
    /** P1-78c, the production signals the nightly audits store. Broken: `uptime:`
     *  (site down), `domain:` (no resolve or no usable TLS), `cert-expiring:` (7 days
     *  or fewer), `function-health:`, `cms:`, `render:`, `form:`. Attention: `cert:`
     *  (8 to 20 days), `links:`, `titles:`, `a11y:`, `deps-far:` (a package behind for
     *  over 90 days). Watch: `deps:`, `smoke:`, `search-console:`. */
    | "uptime"
    | "domain"
    | "cert"
    | "function-health"
    | "cms"
    | "render"
    | "form"
    | "links"
    | "titles"
    | "a11y"
    | "deps"
    | "smoke"
    | "search-console"
    /** R26. The domain's registration (not its certificate): `registration:<id>` lapses
     *  within 60 days, and one fleet-wide `registration-unknown` counts the domains no
     *  lookup answers for. Both Attention. */
    | "registration";
  /** Grouping key in the (component-3) render. */
  siteName: string;
  /** #2409. The site row an item came from, when a collector resolved one. The cockpit
   *  groups an item onto the card with this id, never onto a card that only shares its
   *  name, so a hidden row's item cannot land on a visible namesake. */
  siteId?: string;
  title: string;
  /** Optional URL rendered as a hyperlink on the title. */
  url?: string;
  severity: AttentionSeverity;
  /** Comparable magnitude for NEW/WORSE (vuln count; 1 for binary events). */
  metric: number;
  /** Set by `diffAttention` before render. */
  status?: AttentionStatus;
  /** Set by collectVulnAlerts when Renovate's auto-fix has been retried past the
   *  exhaustion threshold without clearing the vuln. Drives a distinct "auto-fix
   *  failed" chip + filter token; absent on every other item and flavor. */
  autoFixExhausted?: boolean;
  /** Set by collectVulnAlerts when every critical/high advisory is transitive, so the
   *  fix rides Renovate's weekly lock-file window rather than a direct bump. */
  transitiveOnly?: boolean;
  /** Set by `markWaiting` on a transitive-only vuln still present after
   *  TRANSITIVE_ATTENTION_WINDOWS lockfile windows: it goes back to Attention
   *  (the operator, 2026-11-03). */
  transitiveStuck?: boolean;
  /** Set by `markWaiting` (src/alerts/waiting.ts): a scheduled job is still fixing
   *  this and its own threshold has not passed. Shown on the site page only; kept off
   *  the cockpit's tiers, the Needs-you feed and the digest's asks. */
  waiting?: boolean;
  /** OD 87. Set by collectDeadLetterAlerts only on a dead letter whose slug resolves
   *  to a site: the oldest unreplayed row's `received_at`. markWaiting holds the item
   *  until `deadLetterEscalatesAt` of it; absent, the item alarms at once. */
  oldestReceivedAt?: string;
  ask?: string;
  askParts?: string[];
  ageDays?: number;
  /** P1-78b. The item's place on the severity ladder (src/alerts/ladder.ts), set
   *  by `withLevels` once the diff has dated it. Absent before that. */
  level?: Level;
  /** P1-78b. The day the digest snapshot first flagged it (`diffAttention`'s next),
   *  set with `level`: the triage row's age. */
  firstFlaggedAt?: string;
};

/** The digest "Submissions (24h)" telemetry block. bySite lists only sites with
 *  any nonzero count, resolved to names by the caller. */
export type SubmissionsDigestSection = {
  leads: number;
  signups: number;
  spamAuto: number;
  bySite: Array<{ siteName: string; leads: number; signups: number; spamAuto: number }>;
};

/** Input shape for `renderDigestHtml`. Both arrays are required; callers pass `[]` for
 *  empty sections — the renderer handles the empty-state copy. `submissions` is
 *  optional context telemetry (null/absent → section omitted). */
export type DigestSections = {
  readyForYourYes: ReadyItem[];
  needsAttention: AttentionItem[];
  submissions?: SubmissionsDigestSection | null;
};
