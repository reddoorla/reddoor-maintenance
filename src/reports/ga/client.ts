import { readFileSync } from "node:fs";
import { JWT } from "google-auth-library";
import { BetaAnalyticsDataClient } from "@google-analytics/data";
import { fetchPropertyTimeZone } from "./admin.js";
import { withSubjectFailover } from "./failover.js";
import { hostnameOf, isHttpUrl } from "../../util/url.js";
import { siteHostnames } from "../../client/site-host.js";
import { ymd } from "../../util/date.js";
import { nightlyDateHours, reportWindows, type GaDateRange } from "./window.js";

export { nightlyDateHours, REPORT_WINDOW_DAYS, reportWindows, type GaDateRange } from "./window.js";

const ANALYTICS_READONLY = "https://www.googleapis.com/auth/analytics.readonly";
const MS_PER_DAY = 86_400_000;
/** The traffic read's per-call budget: a stalled GA call must not hold the job open (P1-87, PR 6). */
const READ_TIMEOUT_MS = 30_000;

export type GaQuery = {
  /** GA4 numeric property ID (e.g. "471880366"). */
  propertyId: string;
  /** Workspace users to impersonate via domain-wide delegation, tried in order
   *  (auth-failure failover — see `withSubjectFailover`). */
  subjects: string[];
  /** Path to the service-account JSON key. */
  keyPath: string;
  /** Hostnames this site's own traffic arrives on. When non-empty the query is
   *  filtered to them, so `localhost` and Netlify preview hosts are excluded.
   *  Empty means "unfiltered", which is the pre-2026-09 behaviour and the
   *  deliberate fallback for a site row with no usable URL: a filter matching
   *  nothing would silently report zero, which is worse than reporting noise. */
  hostnames: string[];
};

/**
 * The hostnames a site's own traffic can legitimately arrive on: the URL's
 * host and its www/apex twin.
 *
 * Without this the report counts every environment that serves the same
 * analytics tag. On reddoorla.com for the thirty days to 2026-09-14 that was
 * 15,971 `localhost` users against 87 real ones — the smoke suite, which
 * clicks and scrolls and so trips the tag's interaction gate, once per fresh
 * browser context. The report mailed it as a 510% rise while real traffic had
 * halved.
 *
 * Returns [] for anything that is not an http(s) URL, which the caller treats
 * as "do not filter" rather than "match nothing".
 */
export function measuredHostnames(siteUrl: string): string[] {
  if (!isHttpUrl(siteUrl)) return [];
  // The apex/www rule itself lives in src/client/site-host.ts, which is also
  // what `initAnalytics` gates the tag on. Two copies of this would let the
  // emit side and the read side drift apart, and the resulting site reads as
  // "no traffic" rather than "misconfigured" — see that module's header.
  return siteHostnames(hostnameOf(siteUrl));
}

/** Screens Reddoor's nightly audits report: Lighthouse's headless Chrome
 *  (800x600), and the browser audit's Pixel 7 and iPhone 14
 *  (`src/audits/browser.ts`). The operator named these three; that audit's
 *  desktop size, 1366x900, is not among them and stays counted. */
const MONITOR_SCREENS = ["800x600", "412x915", "390x844"];

type GaFilter = Record<string, unknown>;

const isOneOf = (fieldName: string, values: string[]): GaFilter => ({
  filter: { fieldName, inListFilter: { values } },
});
const allOf = (expressions: GaFilter[]): GaFilter => ({ andGroup: { expressions } });

/**
 * Drops Reddoor's own monitoring from a report's count: a session on a monitor
 * screen, AND in the nightly's hours, AND Direct. Two of the three sizes are
 * phones real visitors carry, so no condition is enough alone (the operator,
 * 2026-12-23, Q3 of the wide review).
 *
 * Until every site carries the release that stops audits sending hits
 * (reddoorla/reddoor-maintenance#2432). Remove it once a report's comparison
 * window, 60 days back, starts after that.
 */
function exceptMonitors(range: GaDateRange, timeZone: string): GaFilter {
  return {
    notExpression: allOf([
      isOneOf("screenResolution", MONITOR_SCREENS),
      isOneOf("dateHour", nightlyDateHours(range, timeZone)),
      isOneOf("sessionDefaultChannelGroup", ["Direct"]),
    ]),
  };
}

/** The request body every reader shares: one metric, the site's own hosts, and
 *  `also` when a reader narrows it further. */
function reportRequest(
  property: string,
  range: GaDateRange,
  metric: string,
  hostnames: string[],
  also?: GaFilter,
): Record<string, unknown> {
  // Only the site's own hosts. Omitted entirely when we have no usable
  // hostname, so the number degrades to the unfiltered one instead of to zero.
  const filters = [
    ...(hostnames.length > 0 ? [isOneOf("hostName", hostnames)] : []),
    ...(also ? [also] : []),
  ];
  return {
    property,
    dateRanges: [range],
    metrics: [{ name: metric }],
    ...(filters.length > 0
      ? { dimensionFilter: filters.length === 1 ? filters[0] : allOf(filters) }
      : {}),
  };
}

function firstMetric(resp: {
  rows?: Array<{ metricValues?: Array<{ value?: string | null }> | null }> | null;
}): number {
  const raw = resp.rows?.[0]?.metricValues?.[0]?.value ?? "0";
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) ? n : 0;
}

function readKey(keyPath: string): { client_email: string; private_key: string } {
  return JSON.parse(readFileSync(keyPath, "utf8")) as { client_email: string; private_key: string };
}

/**
 * A report's analytics line (P1-73): GA4 `engagedSessions` on the site's own
 * hosts over {@link reportWindows} — the 30 days that ended the day before yesterday in
 * the property's timezone — and the 30 days before. The email labels it
 * "Engaged visits".
 *
 * Why engaged sessions, not `activeUsers`: from July 2026 a data-centre bot
 * fleet made 522 of ERP Industrials' 932 users in a month, with 24 engaged
 * sessions between them. Engaged sessions (10 s or more, two or more pages, or
 * a conversion) held flat at 180-400 a month through it, and need no bot list
 * to maintain (the operator, decision 2026-10-26-1521). Reddoor's own nightly
 * audits do engage, so {@link exceptMonitors} drops them.
 *
 * The timezone comes from the Admin API on every call, so a property whose
 * zone changes is read in its current one. Throws, like
 * {@link fetchPeriodUsers}, on a non-auth error, a property with no timezone,
 * or once every subject has failed auth; the caller soft-fails.
 */
export async function fetchReportVisits(
  query: GaQuery,
  now: Date,
): Promise<{ current: number; previous: number }> {
  const key = readKey(query.keyPath);
  const propertyId = query.propertyId.trim();
  const property = `properties/${propertyId}`;

  return withSubjectFailover(query.subjects, "GA", async (subject) => {
    const authClient = new JWT({
      email: key.client_email,
      key: key.private_key,
      scopes: [ANALYTICS_READONLY],
      subject,
    });
    const timeZone = await fetchPropertyTimeZone(authClient, propertyId);
    const windows = reportWindows(now, timeZone);
    const client = new BetaAnalyticsDataClient({ authClient });
    const run = async (range: GaDateRange): Promise<number> => {
      const [resp] = await client.runReport(
        reportRequest(
          property,
          range,
          "engagedSessions",
          query.hostnames,
          exceptMonitors(range, timeZone),
        ),
      );
      return firstMetric(resp);
    };
    const current = await run(windows.current);
    const previous = await run(windows.previous);
    return { current, previous };
  });
}

/**
 * Fetch GA4 `activeUsers` for a window and the equal-length window
 * immediately before it, via a domain-wide-delegation service account impersonating each
 * of `subjects` in order until one authenticates. Throws on any non-auth API error, or
 * once every subject has failed auth.
 *
 * No report reads this since P1-73 (they read {@link fetchReportVisits}). The analytics
 * audit and `launch-check` do: they ask "is this property collecting at all", and any
 * user, bot or not, is proof that the tag fires.
 *
 * Previous window: same length as the current period, ending the day before `periodStart`.
 */
export async function fetchPeriodUsers(
  query: GaQuery,
  periodStart: Date,
  periodEnd: Date,
): Promise<{ current: number; previous: number }> {
  const key = readKey(query.keyPath);

  const lengthDays = Math.round((periodEnd.getTime() - periodStart.getTime()) / MS_PER_DAY);
  const prevEnd = new Date(periodStart.getTime() - MS_PER_DAY);
  const prevStart = new Date(prevEnd.getTime() - lengthDays * MS_PER_DAY);
  // Trimmed: a trailing newline from a paste or a `--jq` round-trip would ride
  // into the resource name and 404, which the analytics audit already guards.
  const property = `properties/${query.propertyId.trim()}`;

  return withSubjectFailover(query.subjects, "GA", async (subject) => {
    const authClient = new JWT({
      email: key.client_email,
      key: key.private_key,
      scopes: [ANALYTICS_READONLY],
      subject,
    });
    const client = new BetaAnalyticsDataClient({ authClient });

    const run = async (start: Date, end: Date): Promise<number> => {
      const [resp] = await client.runReport(
        reportRequest(
          property,
          { startDate: ymd(start), endDate: ymd(end) },
          "activeUsers",
          query.hostnames,
        ),
      );
      return firstMetric(resp);
    };

    const current = await run(periodStart, periodEnd);
    const previous = await run(prevStart, prevEnd);
    return { current, previous };
  });
}

/**
 * GA4 `engagedSessions` for each day of `range`, on the site's own hosts: the
 * per-day series the traffic block stores (P1-87, PR 6). Keys are `YYYY-MM-DD`.
 *
 * Days GA omits are absent from the map, not 0: the caller reads a missing day as 0,
 * because GA leaves out empty days. Takes the range as given, so it does not read the
 * property's timezone from the Admin API. Throws on any error, or once every subject
 * has failed auth, and never returns an empty map for a failed read. Once `signal` fires,
 * no further subject is tried.
 */
export async function fetchDailyEngaged(
  query: GaQuery,
  range: GaDateRange,
  signal?: AbortSignal,
): Promise<Map<string, number>> {
  const key = readKey(query.keyPath);
  const property = `properties/${query.propertyId.trim()}`;

  const read = async (subject: string): Promise<Map<string, number>> => {
    const authClient = new JWT({
      email: key.client_email,
      key: key.private_key,
      scopes: [ANALYTICS_READONLY],
      subject,
    });
    const client = new BetaAnalyticsDataClient({ authClient });
    const [resp] = await client.runReport(
      {
        ...reportRequest(property, range, "engagedSessions", query.hostnames),
        dimensions: [{ name: "date" }],
      },
      { timeout: READ_TIMEOUT_MS },
    );
    const days = new Map<string, number>();
    for (const row of resp.rows ?? []) {
      const raw = row.dimensionValues?.[0]?.value ?? "";
      if (!/^\d{8}$/.test(raw)) throw new Error(`GA returned a non-date row: ${raw}`);
      // A metric that is not a whole number is a failed read, never a 0 (review round 1).
      const metric = row.metricValues?.[0]?.value ?? "";
      if (!/^\d+$/.test(metric))
        throw new Error(`GA returned a non-numeric engaged-sessions value for ${raw}: ${metric}`);
      days.set(`${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6, 8)}`, Number(metric));
    }
    return days;
  };
  return withSubjectFailover(query.subjects, "GA", read, signal);
}
