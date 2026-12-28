import { mapRow } from "../../../src/reports/report-fields.js";
import type { ReportRow } from "../../../src/reports/report-row.js";
import type { ReportMirror } from "../../../src/reports/report-mirror.js";
import type { ReportMirrorPatch } from "../../../src/db/fleet-state.js";

/**
 * An in-memory stand-in for the Turso report writer (`makeReportMirror`), for
 * suites that exercise the drafting/queue/recipe logic rather than the store.
 *
 * Inserted rows are mapped with report-fields' `mapRow`, not a bespoke mapper:
 * the creator hands the writer the same column-keyed field set
 * (`draftFields`) that `mapReportRecord` turns into a `reports` row in
 * production, and `mapRow` / `reportRowFromDb` are pinned field-for-field to
 * each other by tests/db/fleet-state.test.ts. So what a test reads back here is
 * the shape production reads back, and assertions stay written in the field
 * vocabulary a reviewer can check against the diff.
 *
 * The real store is exercised end to end against a temp `file:` libSQL database
 * in tests/reports/turso-native-report.e2e.test.ts.
 */
export type FakeReportWriter = ReportMirror & {
  /** Every record handed to `create` (the PRIMARY insert), in order. */
  inserts: Array<{ id: string; fields: Record<string, unknown> }>;
  bodies: Array<{ id: string; html: string }>;
  /** The preview header stored with each body, in `bodies`' order (2026-12-16). */
  bodyHeaders: Array<Uint8Array | null>;
  /** Every `previewHeader` request: the site and the report type it was asked for. */
  previewHeaderCalls: Array<{ siteId: string; reportType: string }>;
  patches: Array<{ id: string; patch: ReportMirrorPatch }>;
  /** What `forSite` answers with: the seeded rows plus every inserted one. */
  rows: ReportRow[];
};

export function makeFakeReportWriter(seed: ReportRow[] = []): FakeReportWriter {
  const inserts: FakeReportWriter["inserts"] = [];
  const bodies: FakeReportWriter["bodies"] = [];
  const bodyHeaders: FakeReportWriter["bodyHeaders"] = [];
  const previewHeaderCalls: FakeReportWriter["previewHeaderCalls"] = [];
  const patches: FakeReportWriter["patches"] = [];
  const rows: ReportRow[] = [...seed];

  return {
    inserts,
    bodies,
    bodyHeaders,
    previewHeaderCalls,
    patches,
    rows,
    create: async (rec) => {
      inserts.push({ id: rec.id, fields: { ...rec.fields } });
      const row = mapRow(rec);
      rows.push(row);
      return row;
    },
    forSite: async (siteId) => rows.filter((r) => r.siteId === siteId),
    body: async (id, html, previewHeader) => {
      bodies.push({ id, html });
      bodyHeaders.push(previewHeader?.bytes ?? null);
    },
    // A stand-in header naming what it was made for, so a test can tell a header
    // made for the wrong site or report type from the right one.
    previewHeader: async (siteId, reportType) => {
      previewHeaderCalls.push({ siteId, reportType });
      return { bytes: new Uint8Array(Buffer.from(`${siteId}:${reportType}`)), plateAt: null };
    },
    patch: async (id, patch: ReportMirrorPatch) => {
      patches.push({ id, patch });
      // The queue flag is read back by the single-queue rule within the same run.
      const row = rows.find((r) => r.id === id);
      if (row && patch.draft_ready !== undefined) row.draftReady = patch.draft_ready === 1;
    },
  };
}
