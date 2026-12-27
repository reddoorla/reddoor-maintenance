/** #539 Phase 5: the Turso write-through for the Reports write surface — and,
 *  since #646 step 4, the surface itself: `create` MINTS nothing (the creator
 *  does) but it is the only place a report row comes into existence, and
 *  `forSite` is the drafting path's read.
 *
 *  Before this, the only report mirrors were UPDATEs on the request path
 *  (approve, override, delivery status, commentary). Everything the DRAFTING
 *  path wrote — the row itself, the rendered body, the queue flag, a re-run's
 *  refreshed scores — reached Turso only via the hourly sync. Two of those were
 *  visible to the operator: a fresh draft's row did not exist, and its preview
 *  route answered "No rendered body stored" for up to an hour.
 *
 *  This never returns null. #585 is the reason: Phase 3's next-due mirror
 *  silently no-opped in production for weeks because the factory returned null
 *  without creds, and a dead dual-write then looked exactly like a healthy one —
 *  the only tell was an ABSENT log suffix nobody was watching for. Here an
 *  unreachable store throws at construction and every write emits one
 *  REPORT_MIRROR line, so an absent line means the wiring is gone, not that
 *  conditions were quiet.
 */
import { openDb, readDbConfig, type Db } from "../db/client.js";
import {
  getReportById,
  insertReportRow,
  listReportsForSite,
  mirrorReportPatch,
  storeRenderedHtml,
  type PreviewHeader,
  type ReportMirrorPatch,
} from "../db/fleet-state.js";
import type { ReportRow } from "./report-row.js";
import { listLeadTimestampsForSite } from "../db/submissions.js";
import { workDoneForSite } from "../db/fleet-events.js";
import type { WorkDone } from "./work-done.js";
import { ymd } from "../util/date.js";
import { DAY_MS } from "./due.js";
import { loadHeaderImage } from "../db/header-images.js";

const dayBefore = (d: Date): string => ymd(new Date(d.getTime() - DAY_MS));

/** The drafting path's whole report surface. Injected as ONE object rather than
 *  as separate parameters because they share a db handle and always travel
 *  together: a caller holding `create` but not `body` produces exactly the
 *  half-written state (row present, preview 404) this module exists to prevent.
 *
 *  Despite the name this is not a mirror. `create` is the PRIMARY write — Turso
 *  mints the report id and owns the row (see `src/reports/create-report.ts`) —
 *  `forSite` is the drafting path's READ, and `body` and `patch` are the only
 *  writes. The name is kept because every composition root and every injection
 *  site already uses it, and a rename would churn ten files to say what this
 *  comment says. */
export type ReportMirror = {
  /** Insert a brand-new report row and return what Turso stored. Not a mirror:
   *  the row exists nowhere else. */
  create: (rec: { id: string; fields: Record<string, unknown> }) => Promise<ReportRow>;
  /** Every report for one site — the single-queue rule's and the period
   *  derivation's read. */
  forSite: (siteId: string) => Promise<ReportRow[]>;
  /** A freshly rendered body for an existing row, with the header the send
   *  would attach stored beside it for the dashboard preview (null or absent:
   *  none, and the preview shows the site's plate). */
  body: (reportId: string, html: string, previewHeader?: PreviewHeader | null) => Promise<void>;
  /** 2026-12-16: the header the send would attach for this site and report
   *  type (`prepareSentHeader` over the stored plate), or null when the site
   *  has no plate or it could not be prepared. Best-effort: never throws, since
   *  the preview falls back to the plate. Optional so a fake mirror need not
   *  answer it; absent, the draft stores no header. */
  previewHeader?: (siteId: string, reportType: string) => Promise<PreviewHeader | null>;
  /** Columns just written to an existing row. */
  patch: (reportId: string, patch: ReportMirrorPatch) => Promise<void>;
  /** P1-127: when each of one site's leads arrived, for the report's LEADS block.
   *  Optional so a fake mirror need not answer it; absent, no block is drafted. */
  leadsForSite?: (site: { id: string; url: string }) => Promise<string[]>;
  /** R22: the work done on one site in a report's period, each end moved back one day. Optional like `leadsForSite`. */
  workDoneForSite?: (siteId: string, start: Date, end: Date) => Promise<WorkDone>;
};

/** Build the drafting-path mirror. Never returns null. `open` is injectable
 *  for tests. */
export async function makeReportMirror(
  open: () => Promise<Db> = () => openDb(readDbConfig()),
): Promise<ReportMirror> {
  let db: Db;
  try {
    db = await open();
  } catch (e) {
    // Refuse to hand back a mirror that cannot write — see makeSiteMirror for
    // why this fails at construction rather than per write.
    throw new Error(`REPORT_MIRROR unavailable: ${(e as Error).message}`, { cause: e });
  }

  const run = async (
    reportId: string,
    op: string,
    /** `false` = the UPDATE matched no row; void = a writer that reports no count. */
    work: (db: Db) => Promise<void | boolean>,
  ) => {
    // Every path below logs EXACTLY ONE line before it throws, so a failed run
    // leaves a trace in the run log, not just a stack.
    let matched: boolean;
    try {
      matched = (await work(db)) !== false;
    } catch (e) {
      console.log(
        `REPORT_MIRROR report=${reportId} op=${op} mirrored=0 error=${(e as Error).message}`,
      );
      throw e;
    }
    // `missed` is its own outcome (#647), the same one `makeSiteMirror`
    // reports: the UPDATE matched no row. No importer exists, so an absent row
    // stays absent and reporting mirrored=1 would claim a write that never landed.
    console.log(`REPORT_MIRROR report=${reportId} op=${op} mirrored=${matched ? "1" : "missed"}`);
    if (!matched) {
      throw new Error(`REPORT_MIRROR report=${reportId} op=${op}: no such row in Turso`);
    }
  };

  return {
    create: async (rec) => {
      await run(rec.id, "create", (d) => insertReportRow(d, rec));
      // Read back rather than map the input: the caller gets what Turso STORED,
      // so a coercion in the mapper can never diverge the returned row from the
      // persisted one.
      const row = await getReportById(db, rec.id);
      if (!row)
        throw new Error(`REPORT_MIRROR report=${rec.id} op=create: row not found after insert`);
      return row;
    },
    forSite: (siteId) => listReportsForSite(db, siteId),
    body: (reportId, html, previewHeader) =>
      run(reportId, "body", (d) => storeRenderedHtml(d, reportId, html, previewHeader ?? null)),
    previewHeader: async (siteId, reportType) => {
      try {
        const plate = await loadHeaderImage(db, siteId);
        if (!plate) return null;
        // Imported here, not at the top: sharp is loaded only by a draft that
        // gets this far.
        const { prepareSentHeader } = await import("./send/render-from-row.js");
        const { bytes } = await prepareSentHeader(plate.bytes, reportType);
        return { bytes, plateAt: plate.generatedAt };
      } catch (e) {
        console.warn(
          `⚠ preview header not stored for site ${siteId}: ${(e as Error).message} — the preview shows the plate`,
        );
        return null;
      }
    },
    patch: (reportId, patch) =>
      run(reportId, "patch", (d) => mirrorReportPatch(d, reportId, patch)),
    leadsForSite: (site) => listLeadTimestampsForSite(db, site),
    // A draft is made partway through its period's last day, and the next period starts the
    // day after. Counting one day back puts that day's later work in the next report.
    workDoneForSite: (siteId, start, end) =>
      workDoneForSite(db, siteId, dayBefore(start), dayBefore(end)),
  };
}
