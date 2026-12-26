import { readFileSync } from "node:fs";
import { JWT } from "google-auth-library";
import { isAuthShapedError, maskAddresses, withSubjectFailover } from "../ga/failover.js";
import { propertyCovers } from "./property.js";
import { ymd } from "../../util/date.js";

const WEBMASTERS_READONLY = "https://www.googleapis.com/auth/webmasters.readonly";
const SC_BASE = "https://searchconsole.googleapis.com/webmasters/v3";
const URL_INSPECTION = "https://searchconsole.googleapis.com/v1/urlInspection/index:inspect";
/** Per request in the traffic read: a stalled socket must not hold the job open (P1-87, PR 6). */
const READ_TIMEOUT_MS = 30_000;
/** Average-position threshold for "on page 1" (10 organic results per page). */
const PAGE_1_MAX_POSITION = 10;
/** Rows to pull for the brand `contains` match. searchAnalytics has no orderBy and returns
 *  rows clicks-desc, so the exact-query row survives into the response only if it isn't paged
 *  out beyond this cap. Sized with wide headroom — a brand has a handful of phrasing variants,
 *  far below 100 — so the exact query (and every variant) is in practice always present. */
export const BRAND_QUERY_ROW_LIMIT = 100;

export type SearchPresenceQuery = {
  /** Path to the service-account JSON key (same one GA uses). */
  keyPath: string;
  /** Workspace users to impersonate via domain-wide delegation, tried in order
   *  (auth-failure failover — see `withSubjectFailover`). */
  subjects: string[];
  /** Explicit Search Console property (`sc-domain:...` or `https://.../`). Overrides auto-resolution. */
  property?: string | undefined;
  /** Site host, used to auto-resolve the property from `sites.list` when `property` is absent. */
  host: string;
  /** Operator-supplied brand hint (e.g. the business name). Matched as a case-insensitive
   *  SUBSTRING (`contains`) of the actual user query — NOT a hard exact string — so it tolerates
   *  phrasing ("red door creative" vs "…creative la"). An exact-query match is preferred when
   *  present; otherwise the most-searched matching query wins. */
  query: string;
  /** Also ask URL Inspection whether this page is in Google's index (R18). */
  inspectUrl?: string | undefined;
};

/** URL Inspection's answer for one page. `unknown` covers no answer, an API error and a
 *  verdict this code does not know: only Google saying so makes a page `indexed`. */
export type PageIndexing = {
  state: "indexed" | "not-indexed" | "unknown";
  /** Google's coverage state in its own words, or why there is no answer. */
  detail: string;
};

export type SearchPresence = {
  /** True when the average position for the query is on page 1 (<= 10). */
  foundOnPage1: boolean;
  /** Rounded average position, or null when not found / no data. */
  position: number | null;
  /** True when a Search Console property was actually resolved for the site (even if the
   *  query then found no data). False ONLY when every subject resolved ZERO matching
   *  properties — a missing/unverified property or lost SA access. Callers must
   *  distinguish these: "property exists, query missed" is fixable with a better query;
   *  "no property at all" is not, and prescribing a query change would silence the real
   *  problem forever (an explicit query that returns nothing is by design never flagged). */
  propertyFound: boolean;
  /** The property the query ran against (#943): the one that returned data, else
   *  the first candidate. Absent when no property resolved. */
  property?: string;
  /** Set when `inspectUrl` was asked and a property resolved. */
  indexing?: PageIndexing;
};

type SiteEntry = { siteUrl: string };

/** Reduce any property string or URL to a bare host: no `sc-domain:`, scheme, `www.`, path, lowercased. */
export function bareHost(s: string): string {
  return s
    .trim()
    .replace(/^sc-domain:/i, "")
    .replace(/^https?:\/\//i, "")
    .split("/")[0]!
    .replace(/^www\./i, "")
    .toLowerCase();
}

/**
 * All Search Console properties matching `host`, ordered for query fallback: Domain
 * (`sc-domain:`) forms first (broadest coverage), then URL-prefix forms. A site can be verified
 * as both; a freshly-created Domain property has no backfilled history, so its data can be empty
 * even while a long-lived URL-prefix property has data — hence we return every match and let the
 * caller try them in order until one returns data. Empty list = nothing matches.
 */
export function resolvePropertyCandidates(entries: SiteEntry[], host: string): string[] {
  const target = bareHost(host);
  const matches = entries.filter((e) => bareHost(e.siteUrl) === target).map((e) => e.siteUrl);
  const domains = matches.filter((s) => s.toLowerCase().startsWith("sc-domain:"));
  const prefixes = matches.filter((s) => !s.toLowerCase().startsWith("sc-domain:"));
  return [...domains, ...prefixes];
}

/**
 * From the queries matching the brand substring, pick the one the brand is actually FOUND
 * by most — the highest-impression row — and return its average position; tie-break on the
 * better (lower) position. Returns undefined when no row carries a numeric position. This is
 * what makes the reported "brand search" position robust to phrasing: with a `contains`
 * filter several variants can match, and we report the position of the variant real users
 * search most, not whichever the operator happened to type. Rows missing `impressions` count
 * as 0 (keeps a single-row, impression-less response — e.g. a test fixture — working). PURE.
 */
export function pickBrandQuery(
  rows: Array<{ position?: number; impressions?: number }>,
): number | undefined {
  let best: { position: number; impressions: number } | undefined;
  for (const r of rows) {
    if (typeof r.position !== "number") continue;
    const impressions = r.impressions ?? 0;
    if (
      best === undefined ||
      impressions > best.impressions ||
      (impressions === best.impressions && r.position < best.position)
    ) {
      best = { position: r.position, impressions };
    }
  }
  return best?.position;
}

/**
 * The brand's reported position from the `contains`-matched rows, preferring an EXACT match.
 * When a returned row's query equals the operator's configured string (case-insensitive), its
 * position is used verbatim — a precisely-configured brand query is honored, with no chance a
 * longer higher-impression variant ("…reviews", "…near me") hijacks the number. Otherwise we
 * fall back to the most-searched matching query (`pickBrandQuery`). Operates only on the rows
 * actually returned: a string `contains` itself, so the exact query is among the `contains`
 * results whenever it has data AND isn't paged out beyond `BRAND_QUERY_ROW_LIMIT` (sized so a
 * brand's handful of phrasing variants always fit; if it ever were paged out, the most-searched
 * fallback still returns a valid brand position). Returns undefined when no row carries a
 * numeric position. PURE.
 */
export function selectBrandPosition(
  rows: Array<{ keys?: string[]; position?: number; impressions?: number }>,
  exactQuery: string,
): number | undefined {
  const want = exactQuery.toLowerCase();
  const exact = rows.find(
    (r) => typeof r.position === "number" && (r.keys?.[0] ?? "").toLowerCase() === want,
  );
  if (exact) return exact.position;
  return pickBrandQuery(rows);
}

type InspectionResponse = {
  inspectionResult?: {
    indexStatusResult?: { verdict?: string; coverageState?: string; googleCanonical?: string };
  };
};

/** Read an inspection as in the index, not in it, or unknown. PURE. */
export function readIndexing(res: InspectionResponse, inspected: string): PageIndexing {
  const r = res.inspectionResult?.indexStatusResult;
  const said = r?.coverageState || "no reason given";
  if (r?.verdict === "PASS") return { state: "indexed", detail: said };
  if (r?.verdict === "NEUTRAL" || r?.verdict === "FAIL") {
    const other =
      r.googleCanonical && r.googleCanonical !== inspected
        ? ` (Google uses ${r.googleCanonical})`
        : "";
    return { state: "not-indexed", detail: `${said}${other}` };
  }
  return { state: "unknown", detail: `URL Inspection gave no verdict (${r?.verdict ?? "none"})` };
}

/** Asks about `siteUrl` and no other address: another page's answer is not the home page's.
 *  Never throws: the property already answered for this subject, so a failure here is this
 *  one page's, and must not cost the report its search position. `refused` is the error
 *  when this account may not ask, which another account may (#2456). */
async function inspectPage(
  jwt: JWT,
  siteUrl: string,
  candidates: string[],
): Promise<{ indexing: PageIndexing; refused?: unknown }> {
  try {
    const inspectionUrl = new URL(siteUrl).href;
    const property = candidates.find((p) => propertyCovers(p, inspectionUrl));
    if (property === undefined) {
      return {
        indexing: {
          state: "unknown",
          detail: `the Search Console property ${candidates.join(", ")} does not cover ${inspectionUrl}, so Google cannot be asked about it: set the site's Search Console property to one that does`,
        },
      };
    }
    const res = await jwt.request<InspectionResponse>({
      url: URL_INSPECTION,
      method: "POST",
      data: { inspectionUrl, siteUrl: property },
      timeout: READ_TIMEOUT_MS,
    });
    return { indexing: readIndexing(res.data, inspectionUrl) };
  } catch (e) {
    const detail = `URL Inspection failed: ${maskAddresses(String((e as Error).message))}`;
    if (!isAuthShapedError(e)) return { indexing: { state: "unknown", detail } };
    const fix = "give the reports account access to the property as a user";
    return { indexing: { state: "unknown", detail: `${detail}: ${fix}` }, refused: e };
  }
}

/** Per-subject "this subject resolved NO matching Search Console property". sites.list only
 *  returns properties the impersonated user can access — a subject that lost access sees an
 *  empty list with no auth error at all — so this opts into subject failover explicitly.
 *  When EVERY subject resolves empty, `fetchSearchPresence` restores the pre-failover
 *  behavior: a plain not-found result, not a throw. */
export class NoPropertyForSubjectError extends Error {
  readonly failoverToNextSubject = true;
  constructor(subject: string, host: string) {
    super(`no Search Console property matching ${host} is visible to ${subject}`);
  }
}

/**
 * Query Google Search Console for the brand's average position on the site over the report
 * period, via a domain-wide-delegation service account impersonating each of `subjects` in
 * order until one authenticates. `query` is a case-insensitive SUBSTRING (`contains`) hint;
 * among the matching user queries we report the position of the exact-match query when
 * present, else the most-searched one (see `selectBrandPosition`) — so it doesn't depend on
 * the operator typing the exact search string, yet honors one verbatim when they do. Uses
 * `property` verbatim when given (operator's choice is final — no fallback); otherwise
 * auto-discovers all matching properties via `sites.list` and tries them in order (Domain
 * first) until one returns data. Throws on any non-auth API error, or once every subject
 * has failed auth — the caller (draftReportForSite) soft-fails.
 *
 * With `inspectUrl`, a property that covers that page is also asked whether it is in the index.
 * An account refused that question gives way to the next one; when every account is, the first
 * account's position stands beside the refusal (#2456).
 */
export async function fetchSearchPresence(
  q: SearchPresenceQuery,
  periodStart: Date,
  periodEnd: Date,
): Promise<SearchPresence> {
  const key = JSON.parse(readFileSync(q.keyPath, "utf8")) as {
    client_email: string;
    private_key: string;
  };

  let refusedInspection: SearchPresence | undefined;
  try {
    return await withSubjectFailover(q.subjects, "Search Console", async (subject) => {
      const jwt = new JWT({
        email: key.client_email,
        key: key.private_key,
        scopes: [WEBMASTERS_READONLY],
        subject,
      });

      const explicit = q.property?.trim();
      let candidates: string[];
      if (explicit) {
        candidates = [explicit];
      } else {
        const list = await jwt.request<{ siteEntry?: SiteEntry[] }>({
          url: `${SC_BASE}/sites`,
          method: "GET",
        });
        candidates = resolvePropertyCandidates(list.data.siteEntry ?? [], q.host);
        if (candidates.length === 0) throw new NoPropertyForSubjectError(subject, q.host);
      }
      const withIndexing = async (found: SearchPresence): Promise<SearchPresence> => {
        if (!q.inspectUrl) return found;
        const { indexing, refused } = await inspectPage(jwt, q.inspectUrl, candidates);
        if (refused === undefined) return { ...found, indexing };
        refusedInspection ??= { ...found, indexing };
        throw refused;
      };

      for (const property of candidates) {
        const res = await jwt.request<{
          rows?: Array<{ keys?: string[]; position?: number; impressions?: number }>;
        }>({
          url: `${SC_BASE}/sites/${encodeURIComponent(property)}/searchAnalytics/query`,
          method: "POST",
          data: {
            startDate: ymd(periodStart),
            endDate: ymd(periodEnd),
            dimensions: ["query"],
            dimensionFilterGroups: [
              {
                filters: [
                  { dimension: "query", operator: "contains", expression: q.query.toLowerCase() },
                ],
              },
            ],
            rowLimit: BRAND_QUERY_ROW_LIMIT,
          },
        });
        const pos = selectBrandPosition(res.data.rows ?? [], q.query.toLowerCase());
        if (typeof pos === "number") {
          // Search Console can average below 1; floor to 1 so the template never
          // renders a nonsensical "#0" (positions are 1-indexed).
          return await withIndexing({
            foundOnPage1: pos <= PAGE_1_MAX_POSITION,
            position: Math.max(1, Math.round(pos)),
            propertyFound: true,
            property,
          });
        }
      }
      // A property WAS resolved (or operator-pinned); the query just found no rows.
      return await withIndexing({
        foundOnPage1: false,
        position: null,
        propertyFound: true,
        property: candidates[0]!,
      });
    });
  } catch (e) {
    if (refusedInspection) return refusedInspection;
    // Every subject resolved zero matching properties — same legitimate "no property"
    // outcome as before failover existed, NOT an analytics soft-failure. Marked
    // propertyFound:false so the draft layer can flag the ACTUAL problem (missing
    // property / lost SA access) instead of blaming the query.
    if (e instanceof NoPropertyForSubjectError)
      return { foundOnPage1: false, position: null, propertyFound: false };
    throw e;
  }
}

/** The query {@link fetchSearchDaily} takes: the same property and site as
 *  {@link SearchPresenceQuery}, without a brand query. */
export type SearchDailyQuery = Omit<SearchPresenceQuery, "query" | "inspectUrl">;

/**
 * Search Console clicks and impressions for each day of `range`, across all search types
 * and queries (no filter group), so the numbers are the property's own totals (P1-87,
 * PR 6). Keys are `YYYY-MM-DD`; a day Search Console omits is absent, not 0.
 *
 * Property resolution and subject failover are {@link fetchSearchPresence}'s: an explicit
 * `property` is used alone, else every `sites.list` match is tried in order. The first
 * candidate that returns rows gives the map; when every candidate answers with none, the map
 * is empty (a true 0). Throws when no property resolves for any subject,
 * or when every candidate fails. It never returns an empty map for a failed read.
 * Once `signal` fires, no further subject or candidate is tried.
 */
export async function fetchSearchDaily(
  q: SearchDailyQuery,
  range: { startDate: string; endDate: string },
  signal?: AbortSignal,
): Promise<Map<string, { clicks: number; impressions: number }>> {
  const key = JSON.parse(readFileSync(q.keyPath, "utf8")) as {
    client_email: string;
    private_key: string;
  };

  const read = async (
    subject: string,
  ): Promise<Map<string, { clicks: number; impressions: number }>> => {
    const jwt = new JWT({
      email: key.client_email,
      key: key.private_key,
      scopes: [WEBMASTERS_READONLY],
      subject,
    });

    const explicit = q.property?.trim();
    let candidates: string[];
    if (explicit) {
      candidates = [explicit];
    } else {
      const list = await jwt.request<{ siteEntry?: SiteEntry[] }>({
        url: `${SC_BASE}/sites`,
        method: "GET",
        timeout: READ_TIMEOUT_MS,
      });
      candidates = resolvePropertyCandidates(list.data.siteEntry ?? [], q.host);
      if (candidates.length === 0) throw new NoPropertyForSubjectError(subject, q.host);
    }

    // The candidates in order until one returns rows, as fetchSearchPresence does: an
    // empty Domain property is not a true 0 while a URL-prefix property holds the data.
    // A request that fails propagates, so a 5xx is not read as "no rows" (P1-87, PR 6).
    for (const property of candidates) {
      signal?.throwIfAborted();
      const res = await jwt.request<{
        rows?: Array<{ keys?: string[]; clicks?: number; impressions?: number }>;
      }>({
        url: `${SC_BASE}/sites/${encodeURIComponent(property)}/searchAnalytics/query`,
        method: "POST",
        data: {
          startDate: range.startDate,
          endDate: range.endDate,
          dimensions: ["date"],
          rowLimit: 1000,
        },
        timeout: READ_TIMEOUT_MS,
      });
      const rows = res.data.rows ?? [];
      if (rows.length === 0) continue;
      const days = new Map<string, { clicks: number; impressions: number }>();
      for (const row of rows) {
        const date = row.keys?.[0];
        if (!date) throw new Error(`Search Console returned a row with no date for ${property}`);
        days.set(date, { clicks: row.clicks ?? 0, impressions: row.impressions ?? 0 });
      }
      return days;
    }
    // Every candidate answered, and none had rows: each day is a true 0.
    return new Map<string, { clicks: number; impressions: number }>();
  };
  return withSubjectFailover(q.subjects, "Search Console", read, signal);
}
