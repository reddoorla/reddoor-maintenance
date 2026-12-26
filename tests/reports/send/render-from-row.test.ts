import type { PreviewHeader } from "../../../src/db/fleet-state.js";
import { describe, it, expect, vi } from "vitest";
import type { WebsiteRow } from "../../../src/fleet/site-row.js";
import type { ReportRow } from "../../../src/reports/report-fields.js";
import { makeWebsiteRow } from "../../_helpers/website-row.js";

/**
 * The ONE path from a stored report row to the rendered email (#539 Phase 4).
 *
 * It exists so an on-demand re-render and the real send cannot drift: a preview
 * whose only job is fidelity is worthless if it renders through a second code
 * path that agrees with the sender only by coincidence. `sendOne` assembles its
 * `ReportData` inline today; this lifts that assembly out unchanged so both go
 * through it.
 *
 * Header processing is stubbed here for the same reason orchestrate.test.ts
 * stubs it: sharp's real work is covered in header-image.test.ts, and the fetch
 * stub hands over placeholder bytes rather than a decodable JPEG.
 */
vi.mock("../../../src/reports/maintenance-email/header-image.js", () => ({
  prepareHeaderImage: vi.fn(async () => ({
    bytes: new Uint8Array([255, 216, 255]),
    contentType: "image/jpeg",
    displayWidth: 600,
    displayHeight: 800,
    placeholderColor: "#cccccc",
  })),
}));

vi.mock("../../../src/reports/header-image/index.js", () => ({
  applyReportTypeHeadline: vi.fn(async (bytes: Uint8Array) => bytes),
}));

const { renderReportFromRow } = await import("../../../src/reports/send/render-from-row.js");
const { rerenderReport } = await import("../../../src/reports/send/rerender.js");
const { headerCidFor } = await import("../../../src/reports/preview-images.js");

const PLATE = new Uint8Array([1, 2, 3]);

function site(over: Partial<WebsiteRow> = {}): WebsiteRow {
  return makeWebsiteRow({
    id: "recSITE",
    name: "Acme Co",
    url: "https://acme.example.com",
    status: "maintained",
    ...over,
  });
}

function report(over: Partial<ReportRow> = {}): ReportRow {
  return {
    id: "recREP",
    reportId: "ACME-2026-08-M",
    siteId: "recSITE",
    reportType: "Maintenance",
    periodStart: "2026-08-01",
    periodEnd: "2026-08-31",
    completedOn: "2026-09-01",
    lighthouse: { performance: 98, accessibility: 100, bestPractices: 96, seo: 92 },
    gaUsersCurrent: null,
    gaUsersPrevious: null,
    searchFoundPage1: null,
    searchPosition: null,
    lastTestedDate: null,
    commentary: null,
    subjectOverride: null,
    draftReady: true,
    approvedToSend: false,
    sentAt: null,
    approvedAt: null,
    approvedBy: null,
    deliveryStatus: "pending",
    renderedHtmlAttachment: null,
    resendMessageId: null,
    period: "2026-08",
    checklist: {},
    autoEvidence: null,
    sendOverride: false,
    overrideReason: null,
    overrideBy: null,
    overrideAt: null,
    withdrawnAt: null,
    withdrawnBy: null,
    sendStartedAt: null,
    ...over,
  } as ReportRow;
}

describe("renderReportFromRow", () => {
  it("renders the report's CURRENT commentary into the html", async () => {
    // The whole point of an on-demand re-render: commentary edited after drafting
    // has to appear. The draft-time artifact by definition cannot show it.
    const r = await renderReportFromRow(
      site(),
      report({ commentary: "Traffic is up 40%." }),
      PLATE,
    );
    expect(r.html).toContain("Traffic is up 40%.");
  });

  it("a commentary edit CHANGES the output — the preview is not a fixed artifact", async () => {
    const before = await renderReportFromRow(site(), report({ commentary: "first draft" }), PLATE);
    const after = await renderReportFromRow(site(), report({ commentary: "second draft" }), PLATE);
    expect(before.html).not.toBe(after.html);
    expect(after.html).toContain("second draft");
    expect(after.html).not.toContain("first draft");
  });

  // P1-117 (the operator, 2026-11-19: "Due date"): a report drafted before its due
  // date is dated, at the top and in the subject's month, by the day it is sent.
  it("dates an early-drafted report by its due date, in the body and the subject", async () => {
    const r = await renderReportFromRow(
      site(),
      report({ completedOn: "2026-09-28", dueOn: "2026-10-03" }),
      PLATE,
    );
    expect(r.html).toContain("10.03.2026");
    expect(r.html).not.toContain("09.28.2026");
    expect(r.subject).toContain("October 2026");
  });

  it("keeps the draft day for a report with no due date (legacy, Launch, Announcement)", async () => {
    const r = await renderReportFromRow(site(), report({ completedOn: "2026-09-28" }), PLATE);
    expect(r.html).toContain("09.28.2026");
    expect(r.subject).toContain("September 2026");
  });

  it("honours subjectOverride, and falls back to the default subject", async () => {
    const overridden = await renderReportFromRow(
      site(),
      report({ subjectOverride: "A hand-written subject" }),
      PLATE,
    );
    expect(overridden.subject).toBe("A hand-written subject");
    const plain = await renderReportFromRow(site(), report(), PLATE);
    expect(plain.subject).not.toBe("A hand-written subject");
    expect(plain.subject).toContain("Acme Co");
  });

  it("returns the inline attachments the send needs, header included", async () => {
    const r = await renderReportFromRow(site(), report(), PLATE);
    expect(r.attachments.length).toBeGreaterThan(0);
    // `inlineContentId`, not `cid` — that is the Resend field name, and the
    // template references it as `cid:acme-co-header`.
    expect(r.attachments.some((a) => a.inlineContentId === "acme-co-header")).toBe(true);
    expect(r.html).toContain("cid:acme-co-header");
  });

  it("returns as previewHeader exactly the header bytes it attached (2026-12-16)", async () => {
    // The dashboard preview serves these bytes in place of `cid:acme-co-header`,
    // so they must be the attachment's, not a second rendering of it.
    const r = await renderReportFromRow(site(), report(), PLATE);
    const header = r.attachments.find((a) => a.inlineContentId === "acme-co-header");
    expect(header).toBeDefined();
    expect(Buffer.from(header!.content as string, "base64")).toEqual(Buffer.from(r.previewHeader));
    expect([...r.previewHeader]).toEqual([255, 216, 255]);
  });

  it("names the header cid as the preview looks it up (headerCidFor)", async () => {
    const r = await renderReportFromRow(site({ name: "Julia Johnson" }), report(), PLATE);
    expect(r.html).toContain(`cid:${headerCidFor("Julia Johnson")}`);
    expect(headerCidFor("Julia Johnson")).toBe("julia-johnson-header");
  });

  it("drops a checklist row whose stored evidence is n/a (decision 17), keeping the rest", async () => {
    const r = await renderReportFromRow(
      site(),
      report({
        autoEvidence: {
          "Maint: CMS Checked": {
            result: "n/a",
            checkedAt: "2026-08-31T00:00:00Z",
            note: "no CMS",
          },
          "Maint: Uptime Checked": {
            result: "pass",
            checkedAt: "2026-08-31T00:00:00Z",
            note: "ok",
          },
        },
      }),
      PLATE,
    );
    expect(r.html).not.toContain("CMS Checked");
    expect(r.html).toContain("Uptime Checked");
    expect(r.html).toContain("Deploy &amp; Function Health");
  });

  it("a Testing send drops every n/a row, beside a fail and an unknown row that still render", async () => {
    const at = "2026-08-31T00:00:00Z";
    const r = await renderReportFromRow(
      site(),
      report({
        reportType: "Testing",
        autoEvidence: {
          "Maint: CMS Checked": { result: "n/a", checkedAt: at, note: "no CMS" },
          "Test: Form Functionality": { result: "n/a", checkedAt: at, note: "no form" },
          "Test: Verified After Updates": { result: "n/a", checkedAt: at, note: "no CI" },
          "Maint: Uptime Checked": { result: "fail", checkedAt: at, note: "down" },
          "Test: Mobile Browsers": { result: "unknown", checkedAt: at, note: "stale" },
        },
      }),
      PLATE,
    );
    for (const gone of ["CMS Checked", "Form Functionality", "Tested After Updates"]) {
      expect(r.html).not.toContain(gone);
    }
    expect(r.html).toContain("Uptime Checked");
    expect(r.html).toContain("Mobile Browsers");
  });

  // P1-127: the LEADS block carries the row's lead counts, and drops out when neither is read.
  it("renders the LEADS block from the row's lead counts, and none when both are unread", async () => {
    const withLeads = await renderReportFromRow(
      site(),
      report({ leadsCurrent: 12, leadsPrevious: 8 }),
      PLATE,
    );
    expect(withLeads.html).toContain(">12 Leads<");
    expect(withLeads.html).toContain("(8 → 12)");
    const without = await renderReportFromRow(
      site(),
      report({ leadsCurrent: null, leadsPrevious: null }),
      PLATE,
    );
    expect(without.html).not.toContain(">LEADS<");
  });

  it("a row with no stored evidence still renders", async () => {
    const r = await renderReportFromRow(site(), report({ autoEvidence: null }), PLATE);
    expect(r.html).toContain("CMS Checked");
  });
});

describe("refresh preview (rerender through renderReportFromRow)", () => {
  it("stores a body without the row the reticked evidence now calls n/a", async () => {
    const NOW = new Date("2026-09-28T12:00:00Z");
    const stamp = "2026-09-28T06:00:00Z";
    const noCms = site({
      functionHealthCheckedAt: stamp,
      cmsReachable: null,
      prismicModels: null,
      prismicModelsCheckedAt: stamp,
    });
    const stored: string[] = [];
    const r = await rerenderReport(
      {
        getReport: async () => report(),
        getSite: async () => noCms,
        loadHeaderPlate: async () => ({ bytes: PLATE, generatedAt: "2026-09-01T00:00:00.000Z" }),
        render: (s, rep, plate) => renderReportFromRow(s, rep, plate),
        store: async (_id, html) => {
          stored.push(html);
          return true;
        },
        storeEvidence: async () => true,
        storeScores: async () => true,
        now: () => NOW,
      },
      "recREP",
    );
    expect(r.status).toBe("rendered");
    expect(stored).toHaveLength(1);
    expect(stored[0]).not.toContain("CMS Checked");
    expect(stored[0]).toContain("Uptime Checked");
  });

  it("stores the attached header beside the body (2026-12-16)", async () => {
    const headers: Array<PreviewHeader | null> = [];
    const r = await rerenderReport(
      {
        getReport: async () => report(),
        getSite: async () => site(),
        loadHeaderPlate: async () => ({ bytes: PLATE, generatedAt: "2026-09-01T00:00:00.000Z" }),
        render: (s, rep, plate) => renderReportFromRow(s, rep, plate),
        store: async (_id, _html, header) => {
          headers.push(header);
          return true;
        },
        storeEvidence: async () => true,
        storeScores: async () => true,
        now: () => new Date("2026-09-28T12:00:00Z"),
      },
      "recREP",
    );
    expect(r.status).toBe("rendered");
    expect(headers).toHaveLength(1);
    expect([...headers[0]!.bytes]).toEqual([255, 216, 255]);
    expect(headers[0]!.plateAt).toBe("2026-09-01T00:00:00.000Z");
  });
});

describe("refresh preview takes the site row's current scores (P1-34)", () => {
  const bestPracticesCell = (html: string) => {
    const at = html.indexOf("Best Practices");
    return html.slice(at, at + 2000).match(/>\s*(\d{1,3})\s*</)?.[1];
  };
  const refresh = async (live: Partial<WebsiteRow>) => {
    const stored: string[] = [];
    await rerenderReport(
      {
        getReport: async () =>
          report({
            lighthouse: { performance: 98, accessibility: 100, bestPractices: 78, seo: 92 },
          }),
        getSite: async () => site(live),
        loadHeaderPlate: async () => ({ bytes: PLATE, generatedAt: "2026-09-01T00:00:00.000Z" }),
        render: (s, rep, plate) => renderReportFromRow(s, rep, plate),
        store: async (_id, html) => stored.push(html) > 0,
        storeEvidence: async () => true,
        storeScores: async () => true,
        now: () => new Date("2026-09-28T12:00:00Z"),
      },
      "recREP",
    );
    return stored[0]!;
  };

  it("renders the site's 100, where a site row with no scores keeps the stored 78", async () => {
    expect(bestPracticesCell(await refresh({}))).toBe("78");
    expect(
      bestPracticesCell(await refresh({ pScore: 98, rScore: 100, bpScore: 100, seoScore: 92 })),
    ).toBe("100");
  });
});

describe("renderReportFromRow reads the nightly testing results at render (11-25)", () => {
  const DAY = 24 * 60 * 60 * 1000;
  // Pinned tightly to the 3-day window: the send's `now` is the real clock, so a pass 2.9
  // days old is in and one 3.1 days old is out.
  const within = new Date(Date.now() - 2.9 * DAY).toISOString();
  const beyond = new Date(Date.now() - 3.1 * DAY).toISOString();
  const old = new Date(Date.now() - 8 * DAY).toISOString();
  const tested = (at: string) =>
    site({ browserCheckedAt: at, crossbrowserOk: true, mobileOk: true, linksOk: true });

  it("adds a freshly passed Testing row to a Maintenance email, though the row stores no Test: evidence", async () => {
    const r = await renderReportFromRow(tested(within), report({ autoEvidence: null }), PLATE);
    expect(r.html).toMatch(/>\s*Desktop Browsers\s*</);
  });

  it("leaves out a pass that is a week old at the send", async () => {
    const r = await renderReportFromRow(tested(old), report({ autoEvidence: null }), PLATE);
    expect(r.html).not.toMatch(/>\s*Desktop Browsers\s*</);
  });

  it("leaves out a pass 3.1 days old at the send, just past the 3-day window", async () => {
    const r = await renderReportFromRow(tested(beyond), report({ autoEvidence: null }), PLATE);
    expect(r.html).not.toMatch(/>\s*Desktop Browsers\s*</);
  });
});
