import { describe, it, expect, vi, beforeEach } from "vitest";
import type { WebsiteRow } from "../../src/fleet/site-row.js";
import type { PreparedHeader } from "../../src/reports/send/render-email.js";

// Mock the live GA/Search enrichment (no network in tests). Default: configured + returns data.
vi.mock("../../src/reports/draft.js", async (orig) => ({
  ...(await orig<typeof import("../../src/reports/draft.js")>()),
  fetchGaVisits: vi.fn(),
  fetchSearch: vi.fn(),
}));
import { fetchGaVisits, fetchSearch } from "../../src/reports/draft.js";
import { scoresFromRow, buildReportDataForSite } from "../../src/reports/report-data.js";

const HEADER: PreparedHeader = {
  bytes: new Uint8Array([1]),
  contentType: "image/jpeg",
  displayWidth: 600,
  displayHeight: 200,
  placeholderColor: "#eee",
};
const NOW = new Date("2026-06-26T12:00:00Z");

function site(over: Partial<WebsiteRow> = {}): WebsiteRow {
  return {
    id: "rec1",
    name: "Acme Co",
    url: "https://acme.example.com",
    status: "maintained",
    maintenanceFreq: "Monthly",
    testingFreq: "Monthly",
    ga4PropertyId: "123",
    searchQuery: "acme",
    reportRecipientsTo: null,
    headerImage: { url: "https://x/h.jpg", filename: "h.jpg", type: "image/jpeg" },
    pScore: 69,
    rScore: 100,
    bpScore: 100,
    seoScore: 100,
    lastLighthouseAuditAt: "2026-06-20T00:00:00Z",
    acceptedWatchConditions: [],
    ...over,
  } as WebsiteRow;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(fetchGaVisits).mockResolvedValue({
    value: { current: 280, previous: 275 },
    softFailed: false,
  });
  vi.mocked(fetchSearch).mockResolvedValue({
    value: { foundOnPage1: true, position: 3, propertyFound: true },
    softFailed: false,
    defaultQueryMissed: false,
    propertyMissing: false,
    notConfigured: false,
    lookup: null,
  });
});

describe("scoresFromRow", () => {
  it("returns the four scores, or null when any is missing", () => {
    expect(scoresFromRow(site())).toEqual({
      performance: 69,
      accessibility: 100,
      bestPractices: 100,
      seo: 100,
    });
    expect(scoresFromRow(site({ pScore: null }))).toBeNull();
  });
});

describe("buildReportDataForSite", () => {
  const scores = { performance: 69, accessibility: 100, bestPractices: 100, seo: 100 };

  it("announcement: GA window 30d + cadence/improvements + header dims", async () => {
    const d = await buildReportDataForSite(site(), "Announcement", NOW, { scores, header: HEADER });
    expect(d.reportType).toBe("Announcement");
    expect(d.gaUsersCurrent).toBe(280);
    expect(d.gaPeriodDays).toBe(30);
    expect(d.searchPosition).toBe(3);
    expect(d.cadence).toEqual({ maintenance: "Monthly", testing: "Monthly" });
    expect(d.improvements).toEqual({ resendForms: true, svelte5: true });
    expect(d.headerWidth).toBe(600);
    expect(d.lastTestedDate).toBeNull(); // announcement has no last-tested line
  });

  it("maintenance: lastTestedDate from the row, GA window, no cadence/improvements", async () => {
    const d = await buildReportDataForSite(site(), "Maintenance", NOW, { scores, header: HEADER });
    expect(d.reportType).toBe("Maintenance");
    expect(d.lastTestedDate).toEqual(new Date("2026-06-20T00:00:00Z"));
    expect(d.gaPeriodDays).toBe(30);
    expect(d.cadence).toBeUndefined();
    expect(d.improvements).toBeUndefined();
  });

  it("launch: no GA fetch at all (launch email shows no analytics)", async () => {
    const d = await buildReportDataForSite(site(), "Launch", NOW, { scores, header: HEADER });
    expect(d.reportType).toBe("Launch");
    expect(d.gaUsersCurrent).toBeUndefined();
    expect(fetchGaVisits).not.toHaveBeenCalled();
  });

  it("omits GA fields when enrichment is unavailable (null)", async () => {
    vi.mocked(fetchGaVisits).mockResolvedValue({ value: null, softFailed: false });
    vi.mocked(fetchSearch).mockResolvedValue({
      value: null,
      softFailed: false,
      defaultQueryMissed: false,
      propertyMissing: false,
      notConfigured: false,
      lookup: null,
    });
    const d = await buildReportDataForSite(site(), "Maintenance", NOW, { scores, header: HEADER });
    expect(d.gaUsersCurrent).toBeUndefined();
    expect(d.searchPosition).toBeUndefined();
  });

  it("automatedTestsPassed: a fresh browser pass on a Maintenance report, never on another type", async () => {
    const passed = site({ browserCheckedAt: "2026-06-26T11:00:00Z", crossbrowserOk: true });
    const maint = await buildReportDataForSite(passed, "Maintenance", NOW, {
      scores,
      header: HEADER,
    });
    expect(maint.automatedTestsPassed).toContain("Test: Desktop Browsers");
    const testing = await buildReportDataForSite(passed, "Testing", NOW, {
      scores,
      header: HEADER,
    });
    expect(testing.automatedTestsPassed).toBeUndefined();
  });
});

/** 2026-12-26 (#2287): the preview carries the LEADS block a draft would. NOW is June 26,
 *  so the last 30 complete days are May 27 to June 25 and the 30 before are Apr 27 to May 26. */
describe("buildReportDataForSite: leads (#2287)", () => {
  const LEADS = {
    read: async () => ["2026-06-20T12:00:00Z", "2026-05-20T12:00:00Z"],
  };

  it("sets the two lead counts on a Maintenance or Testing preview, from the injected reader", async () => {
    for (const type of ["Maintenance", "Testing"] as const) {
      const r = await buildReportDataForSite(site(), type, NOW, {
        scores: scoresFromRow(site())!,
        header: HEADER,
        leadsForSite: LEADS.read,
      });
      expect(r, type).toMatchObject({ leadsCurrent: 1, leadsPrevious: 1 });
    }
  });

  it("leaves the lead counts out when no reader is injected", async () => {
    const r = await buildReportDataForSite(site(), "Maintenance", NOW, {
      scores: scoresFromRow(site())!,
      header: HEADER,
    });
    expect(r).not.toHaveProperty("leadsCurrent");
  });

  it("never reads leads for an Announcement or a Launch", async () => {
    const read = vi.fn(LEADS.read);
    for (const type of ["Announcement", "Launch"] as const) {
      const r = await buildReportDataForSite(site(), type, NOW, {
        scores: scoresFromRow(site())!,
        header: HEADER,
        leadsForSite: read,
      });
      expect(r).not.toHaveProperty("leadsCurrent");
    }
    expect(read).not.toHaveBeenCalled();
  });

  it("leaves the block out when the read fails, and keeps the rest of the preview", async () => {
    const r = await buildReportDataForSite(site(), "Maintenance", NOW, {
      scores: scoresFromRow(site())!,
      header: HEADER,
      leadsForSite: async () => {
        throw new Error("turso down");
      },
    });
    expect(r).not.toHaveProperty("leadsCurrent");
    expect(r.gaUsersCurrent).toBe(280);
  });
});
