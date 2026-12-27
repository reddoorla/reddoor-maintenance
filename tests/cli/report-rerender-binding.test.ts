import { describe, it, expect, vi } from "vitest";
import { makeWebsiteRow } from "../_helpers/website-row.js";
import type { ReportRow } from "../../src/reports/report-fields.js";

const SITE = makeWebsiteRow({
  id: "recSITE",
  name: "Acme Co",
  url: "https://acme.com",
  searchConsoleProperty: "https://acme.com/",
  pScore: 100,
  rScore: 100,
  bpScore: 100,
  seoScore: 100,
});
const GOOGLE = "Maint: Google Indexed";
const REPORT = {
  id: "report_X",
  reportId: "ACME-T",
  siteId: "recSITE",
  reportType: "Testing",
  periodStart: "2026-08-31",
  periodEnd: "2026-09-30",
  dueOn: "2026-10-02",
  sentAt: null,
  approvedToSend: false,
  checklist: { [GOOGLE]: false },
  autoEvidence: { [GOOGLE]: { result: "unknown", checkedAt: null, note: "Not yet measured" } },
  searchFoundPage1: null,
  searchPosition: null,
  lighthouse: { performance: 100, accessibility: 100, bestPractices: 78, seo: 100 },
  withdrawnAt: null,
} as unknown as ReportRow;

vi.mock("../../src/db/client.js", () => ({
  // The refresh's writes run in one transaction; `tx` is the handle they get.
  openDb: async () => ({
    transaction: () => ({ execute: (run: (tx: object) => unknown) => run({}) }),
  }),
  readDbConfig: () => ({ url: "libsql://fake" }),
}));
vi.mock("../../src/db/header-images.js", () => ({
  loadHeaderImage: async () => ({ bytes: new Uint8Array([1]) }),
}));
vi.mock("../../src/reports/send/render-from-row.js", () => ({
  renderReportFromRow: async () => ({
    html: "<html></html>",
    previewHeader: new Uint8Array([0xff, 0xd8, 7]),
  }),
}));
vi.mock("../../src/db/fleet-state.js", () => ({
  getReportById: async () => REPORT,
  getSiteById: async () => SITE,
  storeRenderedHtml: vi.fn(async () => true),
  storeChecklistEvidence: vi.fn(async () => true),
  storeLighthouseScores: vi.fn(async () => true),
  storeGaVisits: vi.fn(async () => true),
  storeLeadCounts: vi.fn(async () => true),
  mirrorHealthFields: vi.fn(async () => true),
}));
vi.mock("../../src/reports/draft.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/reports/draft.js")>()),
  fetchSearch: vi.fn(async () => ({
    value: {
      foundOnPage1: true,
      position: 2,
      propertyFound: true,
      indexing: { state: "indexed" as const, detail: "Submitted and indexed" },
    },
    softFailed: false,
    notConfigured: false,
    lookup: { outcome: "resolved", property: "https://www.acme.com/" },
  })),
  fetchGaVisits: vi.fn(async () => ({ value: { current: 217, previous: 206 }, softFailed: false })),
}));

// P1-127: the lead read, fed one lead from three days ago (inside the 30-day window).
vi.mock("../../src/db/submissions.js", () => ({
  listLeadTimestampsForSite: vi.fn(async () => [
    new Date(Date.now() - 3 * 86_400_000).toISOString(),
  ]),
}));

import { runReportCommand } from "../../src/cli/commands/report.js";
import {
  mirrorHealthFields,
  storeChecklistEvidence,
  storeLighthouseScores,
  storeGaVisits,
  storeLeadCounts,
  storeRenderedHtml,
} from "../../src/db/fleet-state.js";
import { listLeadTimestampsForSite } from "../../src/db/submissions.js";
import { fetchGaVisits, fetchSearch } from "../../src/reports/draft.js";

describe("report --rerender stores the rendered header with the body (2026-12-16)", () => {
  it("passes the header the render attached through to storeRenderedHtml", async () => {
    await runReportCommand(undefined, { rerender: "report_X" });
    const call = vi.mocked(storeRenderedHtml).mock.calls.at(-1)!;
    expect(call[1]).toBe("report_X");
    expect(call[2]).toBe("<html></html>");
    expect([...call[3]!.bytes]).toEqual([0xff, 0xd8, 7]);
  });

  it("stores only against the due date it rendered with, and fails the run when that moved (#2222)", async () => {
    vi.mocked(storeRenderedHtml).mockResolvedValueOnce(false);
    const out = await runReportCommand(undefined, { rerender: "report_X" });
    expect(vi.mocked(storeRenderedHtml).mock.calls.at(-1)![4]).toEqual({ dueOn: "2026-10-02" });
    expect(out.code).toBe(1);
    expect(out.output).toContain("not-stored");
  });
});

describe("report --rerender binds the Google Indexed re-measure to the real IO", () => {
  it("measures with fetchSearch over the report's period and stores the search columns with the evidence", async () => {
    const out = await runReportCommand(undefined, { rerender: "report_X" });
    expect(out.code).toBe(0);
    expect(out.output).toContain("search=measured");

    const [site, start, end] = vi.mocked(fetchSearch).mock.calls[0]!;
    expect(site.id).toBe("recSITE");
    expect([start.toISOString().slice(0, 10), end.toISOString().slice(0, 10)]).toEqual([
      "2026-08-31",
      "2026-09-30",
    ]);

    const call = vi.mocked(storeChecklistEvidence).mock.calls[0]!;
    expect(call[3][GOOGLE]!.result).toBe("pass");
    expect(call[4]).toEqual({ searchFoundPage1: true, searchPosition: 2 });
  });
});

describe("report --rerender binds the score refresh to the real IO (P1-34)", () => {
  it("stores the site row's current scores on the report it was asked to refresh", async () => {
    const out = await runReportCommand(undefined, { rerender: "report_X" });
    expect(out.output).toContain("scores=refreshed scores_change=bp:78→100");
    expect(vi.mocked(storeLighthouseScores).mock.calls.at(-1)).toEqual([
      {},
      "report_X",
      { performance: 100, accessibility: 100, bestPractices: 100, seo: 100 },
    ]);
  });
});

describe("report --rerender binds the Search Console lookup write-back to the real IO (P1-36)", () => {
  it("writes the lookup's three cells to the refreshed report's site", async () => {
    const out = await runReportCommand(undefined, { rerender: "report_X" });
    expect(out.output).toContain("lookup=resolved");
    const [db, siteId, fields] = vi.mocked(mirrorHealthFields).mock.calls.at(-1)!;
    expect(db).toHaveProperty("transaction");
    expect(siteId).toBe("recSITE");
    expect(fields).toMatchObject({
      "Search Console Outcome": "resolved",
      "Search Console Resolved": "https://www.acme.com/",
    });
    expect(typeof fields["Search Console Checked At"]).toBe("string");
  });
});

describe("report --rerender binds the analytics refresh to the real IO (P1-73)", () => {
  it("measures with the draft's own fetchGaVisits as of now and stores the pair on the report", async () => {
    const before = Date.now();
    const out = await runReportCommand(undefined, { rerender: "report_X" });
    expect(out.code).toBe(0);
    expect(out.output).toContain("ga=refreshed");

    const [site, now] = vi.mocked(fetchGaVisits).mock.calls.at(-1)!;
    expect(site.id).toBe("recSITE");
    expect(now.getTime()).toBeGreaterThanOrEqual(before);
    expect(vi.mocked(storeGaVisits).mock.calls.at(-1)!.slice(1)).toEqual([
      "report_X",
      { current: 217, previous: 206 },
    ]);
  });
});

describe("report --rerender binds the leads refresh to the real IO (P1-127)", () => {
  it("reads the report's site's leads and stores the measured pair on the report", async () => {
    const out = await runReportCommand(undefined, { rerender: "report_X" });
    expect(out.code).toBe(0);
    expect(vi.mocked(listLeadTimestampsForSite).mock.calls.at(-1)![1]).toEqual(SITE);
    expect(vi.mocked(storeLeadCounts).mock.calls.at(-1)).toEqual([
      {},
      "report_X",
      { current: 1, previous: 0 },
    ]);
  });
});
