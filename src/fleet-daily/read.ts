/**
 * P1-78a: the Turso half of the nightly `fleet_daily` writer. Nightly only, never
 * on a request path, so the all-time counts here may scan their tables (the
 * EXPLAIN gate covers `src/db/`, the request path's modules). The overview reads
 * the row this writes, not these queries. The one exception is `readLatestDeps`,
 * which the cockpit calls: a week of rows by primary key, newest first.
 */
import { sql } from "kysely";
import type { Db } from "../db/client.js";
import type { DepsSite, FleetDailyCounts, Measured, TrafficCounts } from "./types.js";
import { MALFORMED_HALF, NO_GA_PROPERTY, NO_SEARCH_PROPERTY, OVERVIEW_NIGHTS } from "./types.js";
import type { DepsReading, StoredRow } from "./core.js";
import type { LatestDeps } from "../alerts/production-signals.js";

const failed = (what: string, e: unknown): { value: null; reason: string } => ({
  value: null,
  reason: `${what}: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300),
});

/** Read one block; a failure is null with its reason, never a thrown night. */
export async function measure<T>(what: string, read: () => Promise<T>): Promise<Measured<T>> {
  try {
    return { value: await read() };
  } catch (e) {
    return failed(what, e);
  }
}

/** The newest rows, newest first: enough for a previous row and a merge target. A `night`
 *  that is not `YYYY-MM-DD` (hand-written: `2026-9-30` sorts above every real night as text)
 *  is left out, so it neither throws on the page nor takes a real night's place (#1868). */
export async function readRecentRows(db: Db, limit = 7): Promise<StoredRow[]> {
  const rows = await db
    .selectFrom("fleet_daily")
    .select(["night", "counts", "written_at"])
    .where(
      sql<boolean>`night glob '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]' and date(night) = night`,
    )
    .orderBy("night", "desc")
    .limit(limit)
    .execute();
  return rows.map((r) => ({
    night: r.night,
    counts: JSON.parse(r.counts) as FleetDailyCounts,
    writtenAt: r.written_at,
  }));
}

/** The dependency readings for the deps alarm (P1-78c): the newest row that holds one,
 *  aged to the newest night. A night whose deps measure failed (`value: null`) carries the
 *  run, as the writer does (`runningTotal`), rather than dropping every deps item for a
 *  night and re-dating it the next (review round 2); each site's own `at` still gates
 *  staleness. A week of rows by primary key, so it stays cheap on the request path. Null
 *  before the first reading. */
export async function readLatestDeps(db: Db): Promise<LatestDeps | null> {
  return latestDepsFrom(await readRecentRows(db, 7));
}

/** The dependency readings the deps alarm reads, from rows newest first: the newest row
 *  that holds a reading, under the newest row's night. The writer calls this on tonight's
 *  row before it is stored, so the cockpit counts what tomorrow's read will see. */
export function latestDepsFrom(
  rows: readonly {
    night: string;
    counts: { deps?: Measured<{ sites: Record<string, DepsSite> }> };
  }[],
): LatestDeps | null {
  const withReading = rows.find((r) => r.counts.deps?.value != null);
  const deps = withReading?.counts.deps?.value;
  return deps ? { night: rows[0]!.night, sites: deps.sites } : null;
}

/** P1-78g: one night as the overview reads it: the row without its per-site package
 *  lists (the deps alarm reads those through `readLatestDeps`), so a month of nights
 *  costs the snapshot about 1.5 KB each instead of about 7 KB. */
/** A traffic value with its per-day series optional: an older night on the overview has
 *  none (P1-87, PR 6 review round 1). */
type WithOptionalDaily<T extends { daily: unknown }> = Omit<T, "daily"> & {
  daily?: T["daily"];
};

/** The traffic block as the overview reads it. Each half's per-day series is on the two
 *  newest nights that read that half (#2066), which may be older than the newest row (a night
 *  whose read failed has none), and the per-site array is on the newest night that read a
 *  half. A reader takes the newest night whose half has a value, never the first row, and never
 *  the first with a `daily`: a malformed newest series would pass for the older one (#2104).
 *  Any night may lack `daily` or `sites`, and a half may be unmeasured, so the page ships two
 *  copies of each series, not one per night (P1-87, PR 6 review rounds 1 and 3). */
export type OverviewTraffic = Measured<
  Omit<TrafficCounts, "visits" | "search" | "sites"> & {
    visits: Measured<WithOptionalDaily<NonNullable<TrafficCounts["visits"]["value"]>>>;
    search: Measured<WithOptionalDaily<NonNullable<TrafficCounts["search"]["value"]>>>;
    sites?: TrafficCounts["sites"];
  }
>;

export type OverviewNight = {
  night: string;
  /** `run` is null on a row that does not carry it (review round 2). */
  counts: Omit<FleetDailyCounts, "deps" | "run" | "traffic"> & {
    /** `sitesRead`: how many sites' package lists that night's count adds up. */
    deps: Measured<{ behind: number; sitesRead: number }>;
    run: FleetDailyCounts["run"] | null;
    traffic: OverviewTraffic;
  };
};

export { OVERVIEW_NIGHTS };

/** A block an older or partial row does not carry: unmeasured, never a thrown page. */
const NOT_IN_ROW = { value: null, reason: "not in this row" } as const;

/** A half the row carries whose value is not a reading (P1-87 PR 7a, review round 1). */
const MALFORMED = { value: null, reason: MALFORMED_HALF } as const;

/** A block as the reader hands it on: one that is not an object holding `value`
 *  (missing, or hand-written as `{}`) is unmeasured, never passed through to throw
 *  on the page (P1-78h review round 2). */
function measured<T extends { value: unknown }>(
  b: T | null | undefined,
): T | typeof NOT_IN_ROW | { value: null; reason: string } {
  if (b === null || typeof b !== "object" || !("value" in b)) return NOT_IN_ROW;
  // A null block with no string reason (review of #2105): the page's reason is never missing.
  if (b.value === null) {
    const reason = (b as { reason?: unknown }).reason;
    return { value: null, reason: typeof reason === "string" ? reason : "not readable" };
  }
  return b;
}

/** The reasons the traffic block stores that the page may see (#2113). Any other stored string
 *  is a Google error's text, which stays in the stored row and never reaches the browser. */
const TRAFFIC_REASONS: ReadonlySet<string> = new Set([
  "not in this row",
  "GA not configured",
  "no site read",
  NO_GA_PROPERTY,
  NO_SEARCH_PROPERTY,
  MALFORMED_HALF,
]);

/** A traffic reason passed through only when it is one of the fixed set. */
const fixedReason = (reason: unknown): string =>
  typeof reason === "string" && TRAFFIC_REASONS.has(reason) ? reason : "not readable";

/** The overview's nights, newest first: `OVERVIEW_NIGHTS` rows by primary key, so it
 *  stays cheap on the request path, as `readLatestDeps` does. Every block the overview
 *  reads is guarded the way `readLatestDeps` guards `deps`: a row written before a
 *  block existed (or hand-written) reads it as unmeasured, so `/`, the sign-in
 *  landing, never fails on one (review round 1). */
const isPlain = (x: unknown): x is Record<string, unknown> =>
  x !== null && typeof x === "object" && !Array.isArray(x);

/** A count the page can show: a finite number, not negative. */
const isCount = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x) && x >= 0;

/** A half as stored: a non-array object that holds `value` (the writer always stores it). */
const isHalf = (h: unknown): h is Record<string, unknown> => isPlain(h) && "value" in h;

/** A failed half, with its stored reason when it is a string. */
const unmeasuredHalf = (h: Record<string, unknown>): { value: null; reason: string } => ({
  value: null,
  reason: fixedReason(h.reason),
});

/** The visits half, normalised: its exact keys as stored, and `daily` only when `keepDaily`
 *  is set and it was stored. A half the row does not carry is not in the row; one it carries
 *  with a value that is not a reading is malformed (P1-87 PR 7a, review round 1). */
function visitsHalf(h: unknown, keepDaily: boolean): unknown {
  if (h === undefined) return NOT_IN_ROW;
  if (!isHalf(h)) return MALFORMED;
  const v = h.value;
  if (v === null) return unmeasuredHalf(h);
  if (!isPlain(v) || !isCount(v.current) || !isCount(v.previous)) return MALFORMED;
  const out: Record<string, unknown> = {
    current: v.current,
    previous: v.previous,
    currentWindow: v.currentWindow,
    previousWindow: v.previousWindow,
    sitesRead: v.sitesRead,
    sitesWithProperty: v.sitesWithProperty,
  };
  if (keepDaily && Array.isArray(v.daily)) out.daily = v.daily;
  return { value: out };
}

/** The search half, normalised the way `visitsHalf` is. */
function searchHalf(h: unknown, keepDaily: boolean): unknown {
  if (h === undefined) return NOT_IN_ROW;
  if (!isHalf(h)) return MALFORMED;
  const v = h.value;
  if (v === null) return unmeasuredHalf(h);
  if (!isPlain(v) || !isCount(v.clicks) || !isCount(v.impressions)) return MALFORMED;
  const out: Record<string, unknown> = {
    clicks: v.clicks,
    impressions: v.impressions,
    window: v.window,
    sitesRead: v.sitesRead,
    sitesWithProperty: v.sitesWithProperty,
  };
  if (keepDaily && Array.isArray(v.daily)) out.daily = v.daily;
  return { value: out };
}

/** The traffic block's value when it is a plain object, else null (not in the row, or failed). */
function trafficValue(traffic: unknown): Record<string, unknown> | null {
  const m = measured(traffic as Measured<unknown> | undefined);
  return m.value !== null && isPlain(m.value) ? m.value : null;
}

/** Which nights hold each series: rows come newest first. A half's series is kept on the two
 *  newest nights that read that half: before 6am Pacific the page leaves tonight's row out and
 *  reads the one before, and an open page keeps its snapshot past 6am, so it needs both (#2066).
 *  Both are kept even when the newest one's `daily` is malformed; the page takes its series from
 *  the newest night that read the half, never from an older one instead (#2104, traffic.ts). The
 *  sites sit on one night: no page reads them. */
function seriesNights(rows: StoredRow[]): {
  visitsAt: number[];
  searchAt: number[];
  sitesAt: number;
} {
  const newestTwo = (ok: (row: StoredRow) => boolean): number[] =>
    rows.flatMap((row, i) => (ok(row) ? [i] : [])).slice(0, 2);
  const halves = (row: StoredRow) => {
    const v = trafficValue(row.counts.traffic);
    return {
      visits: visitsHalf(v?.visits, false) as { value: Record<string, unknown> | null },
      search: searchHalf(v?.search, false) as { value: Record<string, unknown> | null },
      hasSites: v !== null && Array.isArray(v.sites),
    };
  };
  return {
    visitsAt: newestTwo((row) => halves(row).visits.value !== null),
    searchAt: newestTwo((row) => halves(row).search.value !== null),
    sitesAt: rows.findIndex((row) => {
      const h = halves(row);
      return h.hasSites && (h.visits.value !== null || h.search.value !== null);
    }),
  };
}

/** One half of a site's traffic (P1-87 PR 7a, #2103), rebuilt from the fields `pick` keeps. A
 *  half the row does not carry is unmeasured; a present half that is not a reading is null. */
function siteHalf(
  h: unknown,
  pick: (v: Record<string, unknown>) => Record<string, number> | null,
): unknown {
  if (h === undefined) return NOT_IN_ROW;
  if (!isHalf(h)) return null;
  if (h.value === null) return unmeasuredHalf(h);
  if (!isPlain(h.value)) return null;
  const v = pick(h.value);
  return v === null ? null : { value: v };
}

/** One site's traffic as the overview reads it (#2103): its id, and each half's counts rebuilt
 *  from their own fields, never passed through. An entry whose id is not a string, or whose
 *  present half is not a reading, is left out (null). */
function siteEntry(e: unknown): { siteId: string; visits: unknown; search: unknown } | null {
  if (!isPlain(e) || typeof e.siteId !== "string") return null;
  const visits = siteHalf(e.visits, (v) =>
    isCount(v.current) && isCount(v.previous) ? { current: v.current, previous: v.previous } : null,
  );
  const search = siteHalf(e.search, (v) =>
    isCount(v.clicks) && isCount(v.impressions)
      ? { clicks: v.clicks, impressions: v.impressions }
      : null,
  );
  return visits === null || search === null ? null : { siteId: e.siteId, visits, search };
}

/** The traffic block for the page: each half normalised, and the series and sites kept only on
 *  the nights `keep` names (review round 3, Group A). A block that is not measured passes
 *  through as unmeasured; a value that is not a plain object is not in the row. */
function overviewTraffic(
  block: unknown,
  keep: { visits: boolean; search: boolean; sites: boolean },
): OverviewTraffic {
  const m = measured(block as Measured<TrafficCounts> | undefined);
  if (m.value === null) return { value: null, reason: fixedReason(m.reason) } as OverviewTraffic;
  if (!isPlain(m.value)) return NOT_IN_ROW;
  const v = m.value;
  return {
    value: {
      visits: visitsHalf(v.visits, keep.visits),
      search: searchHalf(v.search, keep.search),
      ...(keep.sites && Array.isArray(v.sites)
        ? {
            sites: v.sites
              .map(siteEntry)
              .filter((x): x is NonNullable<typeof x> => x !== null) as TrafficCounts["sites"],
          }
        : {}),
    },
  } as OverviewTraffic;
}

export async function readOverviewNights(db: Db): Promise<OverviewNight[]> {
  const rows = await readRecentRows(db, OVERVIEW_NIGHTS);
  // Each half's series sits on the two newest nights that read it, and the sites on the newest
  // that holds them (review round 3, Group A): a failed night does not take them from an older one.
  const at = seriesNights(rows);
  return rows.map(({ night, counts }, i) => {
    const { deps, ...rest } = counts as Partial<FleetDailyCounts>;
    return {
      night,
      counts: {
        ...(rest as Omit<FleetDailyCounts, "deps">),
        run: rest.run ?? null,
        steps: rest.steps ?? {},
        coverage: measured(rest.coverage),
        // The blocks section 8's trends read (P1-78h).
        sites: measured(rest.sites),
        signals: measured(rest.signals),
        leads: measured(rest.leads),
        screenouts: measured(rest.screenouts),
        events: measured(rest.events),
        prsMerged: measured(rest.prsMerged),
        traffic: overviewTraffic(rest.traffic, {
          visits: at.visitsAt.includes(i),
          search: at.searchAt.includes(i),
          sites: i === at.sitesAt,
        }),
        deps:
          deps?.value != null
            ? {
                value: {
                  behind: deps.value.behind,
                  // A site whose list was not read that night is not in the sum.
                  sitesRead: Object.values(deps.value.sites ?? {}).filter(
                    (x) => x?.packages != null,
                  ).length,
                },
              }
            : measured(deps),
      },
    };
  });
}

/** One night's row, or null. */
export async function readRow(db: Db, night: string): Promise<StoredRow | null> {
  const r = await db
    .selectFrom("fleet_daily")
    .select(["night", "counts", "written_at"])
    .where("night", "=", night)
    .executeTakeFirst();
  return r
    ? { night: r.night, counts: JSON.parse(r.counts) as FleetDailyCounts, writtenAt: r.written_at }
    : null;
}

/** Insert the night, or replace it: a re-run of the same night overwrites. */
export async function upsertRow(db: Db, row: StoredRow): Promise<void> {
  const values = {
    night: row.night,
    counts: JSON.stringify(row.counts),
    written_at: row.writtenAt,
  };
  await db
    .insertInto("fleet_daily")
    .values(values)
    .onConflict((oc) => oc.column("night").doUpdateSet(values))
    .execute();
}

/** Submissions by status, all time, and how many the client was told about. */
export async function readLeads(db: Db): Promise<NonNullable<FleetDailyCounts["leads"]["value"]>> {
  const rows = await db
    .selectFrom("submissions")
    .select(["status", sql<number>`count(*)`.as("n")])
    .groupBy("status")
    .execute();
  const by = (s: string): number => Number(rows.find((r) => r.status === s)?.n ?? 0);
  const notified = await db
    .selectFrom("submissions")
    .select(sql<number>`count(*)`.as("n"))
    .where("status", "in", ["new", "read", "archived"])
    .where("notify_status", "=", "sent")
    .executeTakeFirstOrThrow();
  // Every lead whose notify_status is `sent` now, whatever its status: no path deletes a submission,
  // but a bounce flips a sent lead to `bounced`, so this can fall (#1865).
  const everSent = await db
    .selectFrom("submissions")
    .select(sql<number>`count(*)`.as("n"))
    .where("notify_status", "=", "sent")
    .executeTakeFirstOrThrow();
  return {
    new: by("new"),
    read: by("read"),
    archived: by("archived"),
    spamAuto: by("spam_auto"),
    spam: by("spam"),
    notified: Number(notified.n),
    notifiedEver: Number(everSent.n),
  };
}

/** Screen-outs stopped before storage: `honeypot` and `too_fast` only. The legacy
 *  `marked_spam` column is not read (src/db/screenouts.ts no longer counts it). */
export async function readScreenouts(
  db: Db,
): Promise<NonNullable<FleetDailyCounts["screenouts"]["value"]>> {
  const r = await db
    .selectFrom("spam_screenouts")
    .select([
      sql<number>`coalesce(sum(honeypot), 0)`.as("honeypot"),
      sql<number>`coalesce(sum(too_fast), 0)`.as("too_fast"),
    ])
    .executeTakeFirstOrThrow();
  return { honeypot: Number(r.honeypot), tooFast: Number(r.too_fast) };
}

/** Reports sent, all time, less the August `test send via Claude` rows. A row
 *  with no `approved_by` is a real send (NOT LIKE alone would drop it as NULL). */
export async function readReportsSent(db: Db): Promise<number> {
  const r = await db
    .selectFrom("reports")
    .select(sql<number>`count(*)`.as("n"))
    .where("sent_at", "is not", null)
    .where((eb) =>
      eb.or([eb("approved_by", "is", null), eb("approved_by", "not like", "%test send%")]),
    )
    .executeTakeFirstOrThrow();
  return Number(r.n);
}

/** `fleet_events` recorded after `sinceIso` (or all it still holds) and no later
 *  than `untilIso`, the row's own `written_at`, so the next night's window starts
 *  exactly where this one ended and nothing is counted twice. */
export async function readEventsSince(
  db: Db,
  sinceIso: string | null,
  untilIso: string,
): Promise<Record<string, number>> {
  let q = db
    .selectFrom("fleet_events")
    .select(["type", sql<number>`count(*)`.as("n")])
    .where("created_at", "<=", untilIso);
  if (sinceIso !== null) q = q.where("created_at", ">", sinceIso);
  const rows = await q.groupBy("type").execute();
  return Object.fromEntries(rows.map((r) => [r.type, Number(r.n)]));
}

/** Each maintained site's stored package list and its stamp. */
export async function readDepsReadings(db: Db): Promise<DepsReading[]> {
  const rows = await db
    .selectFrom("sites")
    .leftJoin("site_health", "site_health.site_id", "sites.id")
    .select([
      "sites.id as id",
      "sites.name as name",
      "site_health.deps_behind_packages as packages",
      "site_health.deps_behind_packages_at as at",
    ])
    .where("sites.status", "=", "maintained")
    .orderBy("sites.id")
    .execute();
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    packages: r.packages ?? null,
    at: r.at ?? null,
  }));
}

/** The site_health stamps a nightly step writes. */
export const COVERAGE_STAMPS = [
  "security_audit_at",
  "lighthouse_at",
  "domain_checked_at",
  "browser_checked_at",
  "deploy_checked_at",
  "function_health_checked_at",
  "url_checked_at",
  "registration_checked_at",
  "last_smoke_at",
  "form_e2e_checked_at",
  "prismic_models_checked_at",
  "deps_behind_packages_at",
] as const;

/** Per stamp column: how many maintained sites it stamped at or after `sinceIso`
 *  (the same set as the deps lists, so the row agrees with itself). */
export async function readCoverage(db: Db, sinceIso: string): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  // Stamps are `toISOString()` (milliseconds); a run start may come without them, and
  // "…:12Z" sorts after "…:12.500Z" as text. Compare like with like.
  const at = new Date(sinceIso).toISOString();
  for (const col of COVERAGE_STAMPS) {
    const r = await db
      .selectFrom("site_health")
      .innerJoin("sites", "sites.id", "site_health.site_id")
      .select(sql<number>`count(*)`.as("n"))
      .where("sites.status", "=", "maintained")
      .where(`site_health.${col}`, ">=", at)
      .executeTakeFirstOrThrow();
    out[col] = Number(r.n);
  }
  return out;
}
