import type { WebsiteRow } from "../fleet/site-row.js";
import { siteSlug } from "../fleet/site-row.js";
import type { ReportRow } from "../reports/report-fields.js";
import type { SubmissionRow } from "../reports/submission-row.js";
import type { DigestSnapshot } from "../alerts/digest-state.js";
import type { CockpitRollup } from "../db/digest-state.js";
import type { FleetEvent, FleetEventType } from "../db/fleet-events.js";
import type { ScreenOutBucket, ScreenOutTotals } from "../db/screenouts.js";
import type {
  NotifyBounceCounts,
  RawSubmissionEnums,
  SubmissionFilter,
} from "../db/submissions.js";
import type { ProspectAuditListItem } from "../db/prospect-audits.js";
import { NOTIFY_BOUNCE_WINDOW_DAYS } from "../alerts/digest-collectors.js";
import { screenOutsSince } from "../util/date.js";
import { buildCockpitModel } from "./fleet-cockpit.js";
import type { CockpitModel, Tier } from "./fleet-cockpit.js";
import { parseFleetTableQuery, buildFleetTableModel } from "./fleet-table.js";
import type { FleetTableModel } from "./fleet-table.js";
import { parseSubmissionsQuery, buildSubmissionsPageModel, PAGE_SIZE } from "./submissions-page.js";
import { buildSiteAlarm, type SiteAlarmInputs } from "./site-alarm-verdict.js";
import type { LatestDeps } from "../alerts/production-signals.js";
import type { OverviewNight } from "../fleet-daily/read.js";
import type { NightlyStart } from "../fleet-daily/start.js";
import type { SiteDashboardData, SubmissionsPageLoad } from "./page-data.js";
import { isCountedLead, leadPeriods } from "../reports/lead-periods.js";
import { isUnsentLead } from "./submission-rules.js";

/**
 * Every cockpit page's data, derived from the one snapshot (`snapshot.ts`) instead
 * of read from Turso. Runs in the browser, so it imports no store module: only
 * types, and the pure builders the per-page loaders (`page-data.ts`) feed.
 *
 * Each function answers what its loader answers for the same database at the same
 * `now`: the SQL each loader runs is restated here over the snapshot's rows, and
 * tests/dashboard/snapshot-views.test.ts runs every page both ways and compares.
 * Windows are taken at `now`, the moment the page derives, as the loaders take
 * them at the moment they read.
 */

/** `listNewSubmissions`' default cap, which the /fleet Sites cards' submission chips read. */
const NEW_SUBMISSIONS_MAX = 200;
/** The base the page views build their in-app links from: none, so each link is a path. */
const IN_APP_BASE = "";
/** `listSubmissionsForSite`'s default cap. */
const SITE_SUBMISSIONS_MAX = 200;
/** `listSpamReasonsFiltered`'s default cap. */
const SPAM_REASONS_CAP = 2000;
/** The cockpit's Recently lane: the last week's events, at most this many. */
export const RECENT_EVENTS_DAYS = 7;
export const RECENT_EVENTS_LIMIT = 20;
/** P1-87 PR 9: a site's deploy is left out of the overview's feed when a dependency
 *  update merged on that site in this long before it (the merge's line already says the
 *  site changed). The window is inclusive at both ends. */
export const DEPLOY_AFTER_MERGE_MS = 3_600_000;

/** The shared recent read (`recentEvents`, `/fleet`'s Recently lane) leaves out deploys
 *  (P1-87 PR 9, review C1): a deploy after a merge repeats the merge's line, and a burst of
 *  deploys must not fill the read's cap. They come back through `feedDeploys`. Shared with
 *  `loadCockpitModel`'s recent read, the parity tests' reference (#2201). */
export const RECENT_EXCLUDED_TYPES: readonly FleetEventType[] = ["site_deployed"];
/** `/audits` lists this many: plenty for one screen of "recent" without a pager; the
 *  design deliberately has no pagination for this list (v1 non-goal). */
export const RECENT_AUDITS_LIMIT = 25;
/** The site page sums 30 days of screen-outs; the snapshot keeps one day more, so a
 *  page derived the day after the snapshot was taken still has its whole window. */
export const SNAPSHOT_SCREENOUT_DAYS = 31;
const SITE_SPAM_WINDOW_DAYS = 30;

/** The deploys the overview's feed lists (P1-87 PR 9), newest first, at most
 *  `RECENT_EVENTS_LIMIT`. A deploy is left out when a `pr_automerged` event on the same
 *  non-null site has its `ts` in `[deploy.ts - DEPLOY_AFTER_MERGE_MS, deploy.ts]`; a deploy
 *  with no site is always kept. Other types are ignored. With `sinceIso`, only deploys at
 *  or after it are listed, while every merge given still hides one: the caller reads
 *  merges from `DEPLOY_AFTER_MERGE_MS` earlier, so a merge just before the window still
 *  hides the deploy just inside it (#2193). */
export function deploysToShow(events: readonly FleetEvent[], sinceIso?: string): FleetEvent[] {
  const merges = events.filter((e) => e.type === "pr_automerged" && e.siteId !== null);
  const since = sinceIso === undefined ? -Infinity : Date.parse(sinceIso);
  return events
    .filter((e) => e.type === "site_deployed" && Date.parse(e.ts) >= since)
    .filter((d) => {
      if (d.siteId === null) return true;
      const at = Date.parse(d.ts);
      return !merges.some((m) => {
        if (m.siteId !== d.siteId) return false;
        const t = Date.parse(m.ts);
        return t >= at - DEPLOY_AFTER_MERGE_MS && t <= at;
      });
    })
    .sort((a, b) => (a.ts < b.ts ? 1 : a.ts > b.ts ? -1 : 0))
    .slice(0, RECENT_EVENTS_LIMIT);
}

export type CockpitSnapshot = {
  takenAt: string;
  /** The store's change counter when these rows were read (migration 0048), or null
   *  when that read failed (then `gaps` names it and the next navigation is a full load). */
  version: number | null;
  baseUrl: string;
  /** The reads that fell back (`snapshot.ts`); empty when every read worked. */
  gaps: string[];
  /** Mailchimp keys redacted to a marker (see `snapshot.ts`). Null when the read
   *  failed: every page but `/audits` answers 502. */
  sites: WebsiteRow[] | null;
  /** site id → the stored `sites.slug` that `/s/:slug` matches. */
  slugById: ReadonlyMap<string, string>;
  /** Null when the read failed: `/` degrades to none, `/s/:slug` answers 502. */
  reports: ReportRow[] | null;
  digest: DigestSnapshot;
  rollup: CockpitRollup | null;
  recentEvents: FleetEvent[];
  /** P1-87 PR 4: the same week's events for the overview's Lately feed, without the
   *  `fleet_swept` and `site_deployed` rows (`snapshot.ts`). Empty when the read failed
   *  (`gaps` names it). */
  feedEvents: FleetEvent[];
  /** P1-87 PR 9: the same week's deploys the feed lists (`deploysToShow`), newest first.
   *  Empty when the read failed (`gaps` names it). */
  feedDeploys: FleetEvent[];
  deadLetters: ReadonlyMap<string, number>;
  deadLetterOldest: ReadonlyMap<string, string>;
  /** Every submission, newest first. Null when the read failed: `/` and `/s/:slug`
   *  degrade, `/submissions` answers 502. */
  submissions: SubmissionRow[] | null;
  /** By submission id: the stored status and form type of a row whose values are
   *  not ours, which `SubmissionRow` narrows. Normally empty. */
  rawSubmissionEnums: ReadonlyMap<string, RawSubmissionEnums>;
  /** Screen-out buckets for the last `SNAPSHOT_SCREENOUT_DAYS`. */
  screenOuts: ScreenOutBucket[] | null;
  /** Null when the read failed: `/audits` answers 502. */
  audits: ProspectAuditListItem[] | null;
  /** P1-78c. The latest `fleet_daily` dependency readings; null when absent or failed. */
  deps: LatestDeps | null;
  /** P1-78g. The overview's `fleet_daily` nights, newest first, without their package
   *  lists; null when the read failed. Empty before the first night is written. */
  nights: OverviewNight[] | null;
  /** #2087. The newest night's run start as its record gives it; null when none is recorded or the read failed. */
  nightlyStart: NightlyStart | null;
};

/** A read the page cannot do without failed when the snapshot was taken. The page
 *  answers it as its loader's thrown read was answered: a 502. */
export class SnapshotGap extends Error {
  constructor(read: string) {
    super(`snapshot: the ${read} read failed`);
    this.name = "SnapshotGap";
  }
}

/** The cockpit model from its reads, as `loadCockpitModel` has them. Shared by the
 *  loader and the snapshot, so both assemble it the same way. */
export function assembleCockpitModel(
  i: {
    websites: WebsiteRow[];
    reports: ReportRow[];
    prior: DigestSnapshot;
    newSubmissions: SubmissionRow[];
    rollup: CockpitRollup | null;
    recentEvents: FleetEvent[];
    deadLetters: ReadonlyMap<string, number>;
    deadLetterOldestRead: ReadonlyMap<string, string>;
    /** P1-78c. The latest `fleet_daily` dependency readings. */
    deps: LatestDeps | null;
  },
  baseUrl: string,
  now: Date,
): CockpitModel {
  const deadLetterOldest: ReadonlyMap<string, string> =
    i.deadLetters.size > 0 ? i.deadLetterOldestRead : new Map();
  // #783: the roll-up's per-site value is a {total, permanent} breakdown now.
  // `readCockpitRollup` normalizes an older numeric payload into it, so this
  // stays a plain Object.entries and the cockpit keeps rendering after a
  // deploy that lands before the next nightly digest run.
  const notifyBounces: ReadonlyMap<string, NotifyBounceCounts> = new Map(
    Object.entries(i.rollup?.notifyBounces ?? {}),
  );
  return buildCockpitModel(
    i.websites,
    i.reports,
    i.prior,
    baseUrl,
    now,
    i.newSubmissions,
    i.recentEvents,
    notifyBounces,
    i.deadLetters,
    deadLetterOldest,
    i.deps,
  );
}

/** What a submission's `status` and `form_type` columns hold: the SQL compares
 *  these, and a stored value that is not ours (`toStatus` reads it as "new") must
 *  not match a filter it never matched. */
export function storedStatus(s: CockpitSnapshot, r: SubmissionRow): string {
  return s.rawSubmissionEnums.get(r.id)?.status ?? r.status;
}
function storedFormType(s: CockpitSnapshot, r: SubmissionRow): string {
  return s.rawSubmissionEnums.get(r.id)?.formType ?? r.formType;
}

/** The snapshot's sites, which every page but `/audits` cannot do without. */
function sitesOf(s: CockpitSnapshot): WebsiteRow[] {
  if (s.sites === null) throw new SnapshotGap("sites");
  return s.sites;
}

/** SQLite's `lower()`: ASCII only. */
function asciiLower(s: string): string {
  return s.replace(/[A-Z]/g, (c) => c.toLowerCase());
}

/** `submitted_at >= since`, which is false for a NULL column. */
function submittedSince(r: SubmissionRow, since: string): boolean {
  return typeof r.submittedAt === "string" && r.submittedAt >= since;
}

/** `applySubmissionFilter` (src/db/submissions.ts), one row at a time. The search
 *  and reason branches are its LIKEs: the column through SQLite's ASCII-only
 *  `lower()`, the term lowercased in JS first, a NULL column never matching. */
export function matchesSubmissionFilter(
  r: SubmissionRow,
  f: SubmissionFilter,
  stored: { status: string; formType: string } = r,
): boolean {
  if (f.siteId !== undefined && r.siteId !== f.siteId) return false;
  if (f.formType !== undefined && stored.formType !== f.formType) return false;
  if (f.status !== undefined && stored.status !== f.status) return false;
  if (f.from !== undefined && !(typeof r.submittedAt === "string" && r.submittedAt >= f.from))
    return false;
  if (f.to !== undefined && !(typeof r.submittedAt === "string" && r.submittedAt <= f.to))
    return false;
  if (f.search !== undefined && f.search.trim() !== "") {
    const term = f.search.trim().toLowerCase();
    const hit = [r.name, r.email, r.message, r.phone].some(
      (v) => typeof v === "string" && asciiLower(v).includes(term),
    );
    if (!hit) return false;
  }
  if (f.reason !== undefined && f.reason.trim() !== "") {
    const token = f.reason.trim().toLowerCase();
    if (typeof r.spamReason !== "string") return false;
    const list = `,${asciiLower(r.spamReason)},`;
    if (!list.includes(`,${token},`) && !list.includes(`,${token}:`)) return false;
  }
  return true;
}

/** `/`. */
export function cockpitModelFromSnapshot(s: CockpitSnapshot, now: Date): CockpitModel {
  const subs = s.submissions;
  const eventsSince = new Date(now.getTime() - RECENT_EVENTS_DAYS * 86_400_000).toISOString();
  return assembleCockpitModel(
    {
      websites: sitesOf(s),
      reports: s.reports ?? [],
      prior: s.digest,
      newSubmissions:
        subs === null
          ? []
          : subs.filter((r) => storedStatus(s, r) === "new").slice(0, NEW_SUBMISSIONS_MAX),
      rollup: s.rollup,
      recentEvents: s.recentEvents.filter((e) => e.ts >= eventsSince),
      deadLetters: s.deadLetters,
      deadLetterOldestRead: s.deadLetterOldest,
      deps: s.deps,
    },
    // In-app links: a card's, or a dead letter's, `/s/<slug>` or `/triage` is a path on the
    // dashboard's own host, so the page does not hard-code its origin (#2242).
    IN_APP_BASE,
    now,
  );
}

/** `/fleet`'s table. */
export function fleetTableModelFromSnapshot(
  s: CockpitSnapshot,
  params: URLSearchParams,
  /** Each site's level by id, for the Level sort (P1-87, PR 2). Required: without
   *  it a `?sort=level` would come back in name order under a "Level" arrow. */
  tiers: ReadonlyMap<string, Tier>,
  /** The site ids the check filter keeps, when a check is in force (P1-87, PR 8b). */
  keep?: ReadonlySet<string>,
): FleetTableModel {
  return buildFleetTableModel(sitesOf(s), parseFleetTableQuery(params), tiers, keep);
}

/** `/s/:slug`. Null when no site has the slug, as `loadSiteDashboard`. */
export function siteDashboardFromSnapshot(
  s: CockpitSnapshot,
  slug: string,
  now: Date,
): SiteDashboardData | null {
  const site = sitesOf(s).find((w) => s.slugById.get(w.id) === slug);
  if (!site) return null;
  // Not defensive on the site page: the full report set feeds the approve list.
  if (s.reports === null) throw new SnapshotGap("reports");
  const reports = s.reports.filter((r) => r.siteId === site.id);
  const subs = s.submissions;
  // listSubmissionsForSite: the newest, plus any older lead the alarm still counts.
  const submissions =
    subs === null
      ? []
      : subs
          .filter((r) => r.siteId === site.id)
          .filter((r, i) => i < SITE_SUBMISSIONS_MAX || isUnsentLead(r));

  // screenOutTotalsForSite: both halves or nothing.
  let spamTotals: ScreenOutTotals | null = null;
  if (subs !== null && s.screenOuts !== null) {
    const since = screenOutsSince(now, SITE_SPAM_WINDOW_DAYS);
    const totals = { honeypot: 0, tooFast: 0, markedSpam: 0 };
    for (const b of s.screenOuts) {
      if (b.siteId !== site.id || b.date < since) continue;
      totals.honeypot += b.honeypot;
      totals.tooFast += b.tooFast;
    }
    totals.markedSpam = subs.filter(
      (r) => r.siteId === site.id && storedStatus(s, r) === "spam" && submittedSince(r, since),
    ).length;
    spamTotals = totals;
  }

  // readSiteAlarmInputs, each input from the snapshot's fleet-wide reads.
  let bounces: NotifyBounceCounts | null = null;
  if (subs !== null) {
    const since = screenOutsSince(now, NOTIFY_BOUNCE_WINDOW_DAYS);
    bounces = { total: 0, permanent: 0 };
    for (const r of subs) {
      if (r.siteId !== site.id) continue;
      // Newest first, so the first one met is the latest.
      if (isUnsentLead(r))
        bounces.failed = {
          n: (bounces.failed?.n ?? 0) + 1,
          latest: bounces.failed?.latest ?? r.submittedAt ?? "",
        };
      if (r.bounceAckAt !== null && r.bounceAckAt !== undefined) continue;
      if (r.notifyStatus !== "bounced" || !submittedSince(r, since)) continue;
      bounces.total++;
      if (asciiLower(r.bounceType ?? "") === "permanent") bounces.permanent++;
    }
  }
  const deadLetterCount = s.deadLetters.get(slug) ?? 0;
  const oldest = s.deadLetterOldest.get(slug) ?? null;
  const inputs: SiteAlarmInputs = {
    notifyBounces:
      bounces !== null && (bounces.total > 0 || bounces.failed)
        ? new Map([[site.id, bounces]])
        : new Map(),
    deadLetters: deadLetterCount > 0 ? new Map([[slug, deadLetterCount]]) : new Map(),
    deadLetterOldest:
      deadLetterCount > 0 && oldest !== null ? new Map([[slug, oldest]]) : new Map(),
    prior: s.digest,
    deps: s.deps,
  };
  const alarm = buildSiteAlarm(site, reports, IN_APP_BASE, now, inputs);
  // P1-127: every lead the site ever had (the snapshot holds the whole table),
  // not the capped list above.
  const leads =
    subs === null
      ? null
      : leadPeriods(
          subs
            .filter(
              (r) => r.siteId === site.id && isCountedLead(r, site.url) && r.submittedAt !== null,
            )
            .map((r) => r.submittedAt as string),
          now,
        );
  return { site, reports, submissions, leads, spamTotals, alarm };
}

/** `/submissions`. */
export function submissionsPageFromSnapshot(
  s: CockpitSnapshot,
  params: URLSearchParams,
): SubmissionsPageLoad {
  const parsed = parseSubmissionsQuery(params);
  const sites = sitesOf(s);
  if (parsed.siteSlug) {
    const match = sites.find((w) => siteSlug(w.name) === parsed.siteSlug);
    if (!match) return { kind: "no-site", slug: parsed.siteSlug };
    parsed.filter.siteId = match.id;
  }
  if (s.submissions === null) throw new SnapshotGap("submissions");
  const { filter, rawFilter, page } = parsed;
  const bucket = s.submissions.filter((r) =>
    matchesSubmissionFilter(r, filter, {
      status: storedStatus(s, r),
      formType: storedFormType(s, r),
    }),
  );
  const offset = (page - 1) * PAGE_SIZE;
  const wantFacets = filter.status === "spam_auto" || filter.status === "spam";
  const facetReasons = wantFacets
    ? bucket
        .filter((r) => r.spamReason !== null && r.spamReason !== undefined)
        .slice(0, SPAM_REASONS_CAP)
        .map((r) => r.spamReason as string)
        .filter((r) => r !== "")
    : [];
  const newOnlyCount =
    filter.status === undefined ? bucket.filter((r) => storedStatus(s, r) === "new").length : 0;
  return {
    kind: "ok",
    model: buildSubmissionsPageModel({
      rows: bucket.slice(offset, offset + PAGE_SIZE),
      total: bucket.length,
      sites: sites.map((w) => ({ id: w.id, name: w.name })),
      filter,
      rawFilter,
      page,
      facetReasons,
      markableNewCount: filter.status === "new" ? bucket.length : newOnlyCount,
    }),
  };
}

/** `/audits`. */
export function auditsFromSnapshot(s: CockpitSnapshot): ProspectAuditListItem[] {
  if (s.audits === null) throw new SnapshotGap("audits");
  return s.audits;
}
