import type { Db } from "../../db/client.js";
import type { PreviewHeader } from "../../db/fleet-state.js";
import type { WebsiteRow } from "../../fleet/site-row.js";
import type { ReportRow } from "../report-fields.js";
import { reportVersion } from "../report-version.js";
import type { AutoTickSignals, EvidenceRecord } from "../auto-tick.js";
import { retickEvidence, type SearchColumns } from "../retick.js";
import { searchEnrolled } from "../search-enrolled.js";
import { lookupFields, siteLighthouseScores } from "../draft.js";
import type { SearchConsoleOutcome } from "../../fleet/search-console-evidence.js";
import type { LighthouseScores } from "../types.js";

/**
 * Refresh a report's stored HTML body on demand (#539 Phase 4 report review).
 *
 * The console's preview serves `reports.rendered_html`, which is written once at
 * draft time — so commentary edited afterwards does not appear. This regenerates
 * it through `renderReportFromRow`, the same path `sendOne` uses, so the preview
 * is what the client will actually receive rather than an approximation of it.
 *
 * It runs as a batch job (Actions), not in a Netlify function, and that is a
 * deliberate constraint rather than an accident: rendering needs sharp, a native
 * module no function currently bundles, and the alternative — approximating the
 * header geometry to avoid sharp — trades away exactly the fidelity a preview
 * exists to provide.
 *
 * IO is injected so the decision logic is testable without sharp or a
 * database; the CLI binds the real implementations.
 */
export type RerenderDeps = {
  getReport: (reportId: string) => Promise<ReportRow | null>;
  getSite: (siteId: string) => Promise<WebsiteRow | null>;
  /** The clean header plate from Turso (design D5), or null when unstored. */
  loadHeaderPlate: (
    siteId: string,
  ) => Promise<{ bytes: Uint8Array; generatedAt: string | null } | null>;
  render: (
    site: WebsiteRow,
    report: ReportRow,
    headerPlate: Uint8Array,
  ) => Promise<{ html: string; previewHeader?: Uint8Array }>;
  /** Stores the body and, beside it, the header the send attaches (for the
   *  dashboard preview; null when the renderer gave none), only while the row is
   *  unsent and still has the `dueOn` the body was rendered with. Returns whether
   *  it stored (#2222). */
  store: (
    reportId: string,
    html: string,
    previewHeader: PreviewHeader | null,
    dueOn: string | null,
  ) => Promise<boolean>;
  storeEvidence: (
    reportId: string,
    checklist: Record<string, boolean>,
    autoEvidence: Record<string, EvidenceRecord>,
    search: SearchColumns | null,
  ) => Promise<boolean>;
  /** Conditional on the row still being unsent and unapproved, like `storeEvidence`. */
  storeScores: (reportId: string, scores: LighthouseScores) => Promise<boolean>;
  /** The draft's own Search Console fetch over the report's period (`fetchSearch`).
   *  Called for an unsent report on a search-enrolled site: for its evidence when
   *  unapproved, and for the lookup alone when approved and `storeLookup` is wired. */
  measureSearch?: (site: WebsiteRow, periodStart: Date, periodEnd: Date) => Promise<SearchSignal>;
  /** Writes the #943 lookup cells to the site's `site_health` row, as the draft
   *  does (P1-36). Returns whether a row matched. */
  storeLookup?: (siteId: string, fields: Record<string, unknown>) => Promise<boolean>;
  /** The draft's own GA fetch (`fetchGaVisits`): engaged visits over the report's
   *  30 days before `now`, and the 30 before. Never throws; null when GA is
   *  not configured, the site has no property, or the API soft-failed (P1-73). */
  measureVisits?: (site: WebsiteRow, now: Date) => Promise<{ value: GaVisits | null }>;
  /** Conditional on the row still being unsent and unapproved, like `storeScores`. */
  storeVisits?: (reportId: string, visits: GaVisits) => Promise<boolean>;
  /** P1-127: the draft's lead count (`measureLeads`) over the same windows as
   *  `measureVisits`. Null when the read failed. */
  measureLeads?: (
    site: WebsiteRow,
    now: Date,
  ) => Promise<{ current: number; previous: number } | null>;
  /** Conditional on the row still being unsent and unapproved, like `storeVisits`. */
  storeLeads?: (reportId: string, leads: { current: number; previous: number }) => Promise<boolean>;
  now: () => Date;
};

/** A report's analytics pair, as the `ga_users_*` columns hold it. */
export type GaVisits = { current: number; previous: number };

/** Whether this refresh re-measured Google Indexed: `measured` (a query ran),
 *  `unavailable` (soft-fail or no credentials), `skipped` (locked, not enrolled,
 *  no period, or no fetch wired). */
export type SearchStatus = "measured" | "unavailable" | "skipped";

/** The search signal plus what its Search Console lookup resolved, or null when
 *  the lookup did not run (`fetchSearch`'s `lookup`). */
export type SearchSignal = AutoTickSignals["search"] & {
  lookup?: { outcome: SearchConsoleOutcome; property: string | null } | null;
};

/** What this refresh did with the Search Console lookup (P1-36): the outcome it
 *  wrote to `site_health`, `not-run` (nothing measured, nothing written),
 *  `no-row` (the site has no health row) or `write-failed`. */
export type LookupStatus = SearchConsoleOutcome | "not-run" | "no-row" | "write-failed";

export type EvidenceStatus = "reticked" | "unchanged" | "locked" | "not-written";

/** Whether this refresh took the site row's current Lighthouse scores (P1-34):
 *  `refreshed` (written and rendered), `unchanged` (already equal), `locked`
 *  (approved), `site-missing` (a site score is null, stored ones kept),
 *  `not-written` (the conditional write matched nothing). */
export type ScoresStatus = "refreshed" | "unchanged" | "locked" | "site-missing" | "not-written";

/** Whether this refresh re-measured the analytics line (P1-73): `refreshed`
 *  (written and rendered), `unchanged` (already equal), `locked` (approved),
 *  `unavailable` (no GA here, no property, or a soft-fail: stored numbers kept),
 *  `skipped` (no fetch wired, or a Launch report, which shows none), `not-written` (the conditional write matched nothing). */
export type GaStatus =
  "refreshed" | "unchanged" | "locked" | "unavailable" | "skipped" | "not-written";

export type RerenderResult =
  | {
      status: "rendered";
      reportId: string;
      bytes: number;
      headerSource: "turso";
      evidence: EvidenceStatus;
      search: SearchStatus;
      scores: ScoresStatus;
      scoresChange: string | null;
      lookup: LookupStatus;
      ga: GaStatus;
      gaChange: string | null;
      leadsChange: string | null;
    }
  /** Rendered, but the row was sent, approved, refreshed or re-dated meanwhile, so its
   *  stored data and body were kept (#2222, #1725). */
  | { status: "not-stored"; reportId: string }
  /** Already sent: its stored body is the record of what the client received. */
  | { status: "already-sent"; reportId: string }
  | {
      status: "no-header";
      reportId: string;
      evidence: EvidenceStatus;
      search: SearchStatus;
      scores: ScoresStatus;
      scoresChange: string | null;
      lookup: LookupStatus;
      ga: GaStatus;
      gaChange: string | null;
      leadsChange: string | null;
    }
  | { status: "not-found"; reportId: string };

export async function rerenderReport(
  deps: RerenderDeps,
  reportId: string,
): Promise<RerenderResult> {
  const report = await deps.getReport(reportId);
  if (!report) return { status: "not-found", reportId };

  // Refuse a sent report BEFORE doing any work. Its stored body is the record of
  // what the client actually received; regenerating it would overwrite that with
  // something nobody was sent — and today's row would not even reproduce it,
  // since commentary and scores have moved on since.
  if (report.sentAt !== null) return { status: "already-sent", reportId };

  const site = await deps.getSite(report.siteId);
  if (!site) return { status: "not-found", reportId };

  const measured = await measureSearch(deps, site, report);
  const lookup = await storeLookup(deps, site.id, measured);
  const signal = report.approvedToSend ? undefined : measured;
  const searchStatus: SearchStatus =
    signal === undefined
      ? "skipped"
      : signal.softFailed || signal.notConfigured
        ? "unavailable"
        : "measured";

  let current = report;
  let evidence: EvidenceStatus;
  const retick = retickEvidence(site, report, deps.now(), signal);
  if (retick.status === "reticked") {
    const written = await deps.storeEvidence(
      reportId,
      retick.checklist,
      retick.autoEvidence,
      retick.search,
    );
    if (written) {
      current = {
        ...report,
        checklist: retick.checklist,
        autoEvidence: retick.autoEvidence,
        ...(retick.search ?? {}),
      };
      evidence = "reticked";
    } else {
      evidence = "not-written";
    }
  } else {
    evidence = retick.status;
  }

  const refresh = await refreshScores(deps, reportId, site, current);
  current = refresh.report;
  const { scores, scoresChange } = refresh;

  const visits = await refreshVisits(deps, reportId, site, current);
  current = visits.report;
  const { ga, gaChange } = visits;
  const leads = await refreshLeads(deps, reportId, site, current);
  current = leads.report;
  const { leadsChange } = leads;

  const plate = await deps.loadHeaderPlate(site.id);
  // Named, not rendered around: a report with no header is already blocked at
  // approve, and a preview that quietly omitted it would disagree with both
  // the email and that block.
  if (!plate) {
    return {
      status: "no-header",
      reportId,
      evidence,
      search: searchStatus,
      scores,
      scoresChange,
      lookup,
      ga,
      gaChange,
      leadsChange,
    };
  }

  const { html, previewHeader } = await deps.render(site, current, plate.bytes);
  const header = previewHeader ? { bytes: previewHeader, plateAt: plate.generatedAt } : null;
  if (!(await deps.store(reportId, html, header, current.dueOn))) {
    return { status: "not-stored", reportId };
  }
  return {
    status: "rendered",
    reportId,
    bytes: html.length,
    headerSource: "turso",
    evidence,
    search: searchStatus,
    scores,
    scoresChange,
    lookup,
    ga,
    gaChange,
    leadsChange,
  };
}

/** Thrown inside {@link atomicRerenderDeps}' transaction to undo it. */
class RefreshRefused extends Error {}

/**
 * The deps `bind` gives, with every write to the report held until its body is
 * stored, and then made in one transaction (#1725). A row can then never hold
 * numbers its stored preview does not show: a render that fails, a missing header
 * plate or a refused store leaves both as they were. The transaction also refuses
 * a row whose {@link reportVersion} moved since it was read, so two refreshes that
 * overlap cannot leave one's numbers beside the other's body.
 *
 * `storeLookup` is not held: it writes the site's row, not the report.
 */
export async function atomicRerenderDeps(
  db: Db,
  bind: (db: Db) => Promise<RerenderDeps>,
): Promise<RerenderDeps> {
  const deps = await bind(db);
  let read: ReportRow | null = null;
  let held: Array<(d: RerenderDeps) => Promise<boolean> | undefined> = [];
  // The stores below refuse a withdrawn row, so say so before the body is rendered.
  const hold = async (write: (d: RerenderDeps) => Promise<boolean> | undefined) => {
    if (read === null || read.withdrawnAt !== null) return false;
    held.push(write);
    return true;
  };
  return {
    ...deps,
    getReport: async (id) => {
      held = [];
      return (read = await deps.getReport(id));
    },
    storeEvidence: (...a) => hold((d) => d.storeEvidence(...a)),
    storeScores: (...a) => hold((d) => d.storeScores(...a)),
    ...(deps.storeVisits && { storeVisits: (...a) => hold((d) => d.storeVisits?.(...a)) }),
    ...(deps.storeLeads && { storeLeads: (...a) => hold((d) => d.storeLeads?.(...a)) }),
    store: async (reportId, ...body) => {
      try {
        await db.transaction().execute(async (trx) => {
          const d = await bind(trx);
          const now = await d.getReport(reportId);
          if (!read || !now || reportVersion(now) !== reportVersion(read)) {
            throw new RefreshRefused();
          }
          for (const write of held) if (!(await write(d))) throw new RefreshRefused();
          if (!(await d.store(reportId, ...body))) throw new RefreshRefused();
        });
        return true;
      } catch (e) {
        if (e instanceof RefreshRefused) return false;
        throw e;
      }
    },
  };
}

/**
 * #2157: the deps a nightly re-date renders with. The row is read with the
 * cycle's new due date in memory, so the body shows the date it will send on,
 * and the body is stored by `storeBody`, the one conditional write that sets the
 * body, the due date and the period together (`storeRedatedBody`). Its false reads
 * as "not-stored": an approval, a send claim, a send, a withdraw or a superseding
 * draft landed while the body rendered, or the nightly's mark or its date changed
 * (he approved and unapproved it, or another run re-dated it).
 */
export function redatedRerenderDeps(
  base: RerenderDeps,
  dueOn: string,
  storeBody: (
    reportId: string,
    html: string,
    previewHeader: PreviewHeader | null,
  ) => Promise<boolean>,
): RerenderDeps {
  return {
    ...base,
    getReport: async (id) => {
      const row = await base.getReport(id);
      return row && { ...row, dueOn };
    },
    store: (id, html, previewHeader) => storeBody(id, html, previewHeader),
  };
}

const SCORE_LABELS: Array<[keyof LighthouseScores, string]> = [
  ["performance", "p"],
  ["accessibility", "a"],
  ["bestPractices", "bp"],
  ["seo", "seo"],
];

/** An unsent, unapproved report takes the site row's current scores, the same
 *  read the draft makes. An approved one keeps what was approved. */
async function refreshScores(
  deps: RerenderDeps,
  reportId: string,
  site: WebsiteRow,
  report: ReportRow,
): Promise<{ report: ReportRow; scores: ScoresStatus; scoresChange: string | null }> {
  const unchanged = { report, scoresChange: null };
  if (report.approvedToSend) return { ...unchanged, scores: "locked" };
  const live = siteLighthouseScores(site);
  if (!live) return { ...unchanged, scores: "site-missing" };
  const stored = report.lighthouse;
  const change = stored
    ? SCORE_LABELS.filter(([k]) => stored[k] !== live[k])
        .map(([k, label]) => `${label}:${stored[k]}→${live[k]}`)
        .join(",")
    : `none→${SCORE_LABELS.map(([k, label]) => `${label}:${live[k]}`).join(",")}`;
  if (!change) return { ...unchanged, scores: "unchanged" };
  if (!(await deps.storeScores(reportId, live))) return { ...unchanged, scores: "not-written" };
  return { report: { ...report, lighthouse: live }, scores: "refreshed", scoresChange: change };
}

/** An unsent, unapproved report takes the analytics line a draft made now would
 *  carry (P1-73): the draft's own fetch, over the report's 30 days. A draft
 *  made before P1-73 holds `activeUsers` over its own period, and this is how it
 *  picks up engaged visits without a hand-written write. An approved one keeps
 *  what was approved; a fetch that comes back empty keeps what is stored. */
async function refreshVisits(
  deps: RerenderDeps,
  reportId: string,
  site: WebsiteRow,
  report: ReportRow,
): Promise<{ report: ReportRow; ga: GaStatus; gaChange: string | null }> {
  const unchanged = { report, gaChange: null };
  if (!deps.measureVisits || !deps.storeVisits) return { ...unchanged, ga: "skipped" };
  // The launch email shows no analytics and its draft never fetches GA.
  if (report.reportType === "Launch") return { ...unchanged, ga: "skipped" };
  if (report.approvedToSend) return { ...unchanged, ga: "locked" };
  const { value } = await deps.measureVisits(site, deps.now());
  if (!value) return { ...unchanged, ga: "unavailable" };
  const before = `${report.gaUsersCurrent ?? "none"}/${report.gaUsersPrevious ?? "none"}`;
  const after = `${value.current}/${value.previous}`;
  if (before === after) return { ...unchanged, ga: "unchanged" };
  if (!(await deps.storeVisits(reportId, value))) return { ...unchanged, ga: "not-written" };
  return {
    report: { ...report, gaUsersCurrent: value.current, gaUsersPrevious: value.previous },
    ga: "refreshed",
    gaChange: `${before}→${after}`,
  };
}

/** P1-127: an unsent, unapproved report takes the lead counts a draft made now
 *  would carry, so its LEADS block covers the same days as the GA visits that
 *  {@link refreshVisits} just refreshed. Same locks; a failed read keeps what
 *  is stored. `leadsChange` names the move the way `gaChange` does, or is null. */
async function refreshLeads(
  deps: RerenderDeps,
  reportId: string,
  site: WebsiteRow,
  report: ReportRow,
): Promise<{ report: ReportRow; leadsChange: string | null }> {
  const unchanged = { report, leadsChange: null };
  if (!deps.measureLeads || !deps.storeLeads) return unchanged;
  if (report.reportType !== "Maintenance" && report.reportType !== "Testing") return unchanged;
  if (report.approvedToSend) return unchanged;
  const value = await deps.measureLeads(site, deps.now());
  if (!value) return unchanged;
  const before = `${report.leadsCurrent ?? "none"}/${report.leadsPrevious ?? "none"}`;
  const after = `${value.current}/${value.previous}`;
  if (before === after) return unchanged;
  if (!(await deps.storeLeads(reportId, value))) return unchanged;
  return {
    report: { ...report, leadsCurrent: value.current, leadsPrevious: value.previous },
    leadsChange: `${before}→${after}`,
  };
}

/** Google Indexed is measured only where the draft would measure it: an unsent
 *  report (a sent one never reaches here), a search-enrolled site, and the
 *  report's own period. An approved report is measured only for its lookup, and
 *  only when there is somewhere to store it. `fetchSearch` never throws; a
 *  soft-fail comes back flagged. */
async function measureSearch(
  deps: RerenderDeps,
  site: WebsiteRow,
  report: ReportRow,
): Promise<SearchSignal | undefined> {
  if (!deps.measureSearch || report.sentAt !== null) return undefined;
  if (report.approvedToSend && !deps.storeLookup) return undefined;
  if (!searchEnrolled(site)) return undefined;
  if (!report.periodStart || !report.periodEnd) return undefined;
  return deps.measureSearch(site, new Date(report.periodStart), new Date(report.periodEnd));
}

/** The lookup is site state, not report content, so an approved report's lock
 *  does not cover it. Best-effort like the draft's: a failed write is named on
 *  the line and never blocks the preview. */
async function storeLookup(
  deps: RerenderDeps,
  siteId: string,
  measured: SearchSignal | undefined,
): Promise<LookupStatus> {
  const ran = measured?.lookup;
  if (!ran || !deps.storeLookup) return "not-run";
  try {
    const matched = await deps.storeLookup(siteId, lookupFields({ lookup: ran }, deps.now()));
    return matched ? ran.outcome : "no-row";
  } catch (e) {
    console.warn(`⚠ Search Console lookup write failed for ${siteId}: ${(e as Error).message}`);
    return "write-failed";
  }
}

/** One line per run, machine-greppable, emitted for every outcome — an absent
 *  line means the job never ran, never that it ran and did nothing. */
export function formatRerenderResult(r: RerenderResult): string {
  const suffix =
    r.status === "rendered"
      ? ` bytes=${r.bytes} header=${r.headerSource} evidence=${r.evidence} search=${r.search}${scoresSuffix(r)}`
      : r.status === "no-header"
        ? ` stored=no evidence=${r.evidence} search=${r.search}${scoresSuffix(r)}`
        : "";
  return `REPORT_RERENDER report=${r.reportId} status=${r.status}${suffix}`;
}

function scoresSuffix(r: {
  scores: ScoresStatus;
  scoresChange: string | null;
  lookup: LookupStatus;
  ga: GaStatus;
  gaChange: string | null;
  leadsChange: string | null;
}): string {
  return (
    ` scores=${r.scores}${r.scoresChange ? ` scores_change=${r.scoresChange}` : ""} lookup=${r.lookup}` +
    ` ga=${r.ga}${r.gaChange ? ` ga_change=${r.gaChange}` : ""}` +
    (r.leadsChange ? ` leads_change=${r.leadsChange}` : "")
  );
}
