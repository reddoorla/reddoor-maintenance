import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderReportEmail, type PreparedHeader } from "../../../src/reports/send/render-email.js";
import { renderReportHtml } from "../../../src/reports/render.js";
import type { ReportData } from "../../../src/reports/types.js";

/**
 * 2026-12-26 (#2406): the attach gate reads the HTML the renderer produced. The
 * renderer is stubbed here so the HTML can hold the commentary alone, with no
 * checklist image: the case a real render cannot reach, since every Maintenance
 * and Testing report carries its own check.
 */
vi.mock("../../../src/reports/render.js", () => ({
  renderReportHtml: vi.fn(),
}));

const HEADER: PreparedHeader = {
  bytes: new Uint8Array([1, 2, 3]),
  contentType: "image/jpeg",
  displayWidth: 600,
  displayHeight: 200,
  placeholderColor: "#eee",
};

const DATA = {
  siteName: "Acme Co",
  siteUrl: "https://acme.example.com",
  reportType: "Maintenance",
  completedOn: new Date("2026-12-01T00:00:00Z"),
  lighthouse: { performance: 90, accessibility: 100, bestPractices: 82, seo: 95 },
  lastTestedDate: null,
  commentary: null,
  headerImageCid: "acme-co-header",
} as unknown as ReportData;

const CTX = { header: HEADER, cidName: "acme-co-header" };

describe("renderReportEmail's check attachment follows the cid the HTML loads", () => {
  beforeEach(() => {
    vi.mocked(renderReportHtml).mockReset();
  });

  it("attaches no check when the HTML only names the cid, as commentary text", async () => {
    vi.mocked(renderReportHtml).mockResolvedValue({
      html: "<p>Check cid:rd-check-png here, or src=&quot;cid:rd-check-png&quot; as text.</p>",
    } as Awaited<ReturnType<typeof renderReportHtml>>);
    const { attachments } = await renderReportEmail(DATA, CTX);
    expect(attachments.map((a) => a.inlineContentId)).toEqual(["acme-co-header"]);
  });

  it("attaches the check when an image loads the cid", async () => {
    vi.mocked(renderReportHtml).mockResolvedValue({
      html: '<img src="cid:rd-check-png" alt="✓">',
    } as Awaited<ReturnType<typeof renderReportHtml>>);
    const { attachments } = await renderReportEmail(DATA, CTX);
    expect(attachments.map((a) => a.inlineContentId)).toEqual(["acme-co-header", "rd-check-png"]);
  });
});
