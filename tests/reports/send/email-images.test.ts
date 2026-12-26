import { describe, it, expect } from "vitest";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import type { ReportRow } from "../../../src/reports/report-fields.js";
import { renderReportFromRow } from "../../../src/reports/send/render-from-row.js";
import { makeWebsiteRow } from "../../_helpers/website-row.js";
import signatures from "./email-images.signatures.json" with { type: "json" };

/**
 * The images a report email sends, pinned per report type, with real sharp and
 * the committed clean plate. Deliberately NOT pinned:
 *  - a hash of the header bytes. JPEG encoders differ by sharp release and CPU,
 *    so a dependency bump or a laptop run would fail with nothing changed.
 *  - the HTML. It changes with every wording edit.
 * Instead the header is checked by its decoded format and size, and by a coarse
 * pixel signature: the header shrunk to a 48x24 grid, alpha dropped, compared
 * with the committed grid within ±12 per channel, room for a sharp release that
 * shrinks a JPEG differently. 16x8 could not tell Maintenance
 * from Testing (their grids differ by 9 at most), so the grid is 48x24, where
 * every pair differs by 32 or more. Each type stamps its own headline, so the
 * four signatures must be distinguishable; that is asserted below.
 * Regenerate the signatures only on a deliberate change to the header: they are
 * `signature(r.previewHeader)` for each type.
 */

const TOLERANCE = 12;
const GRID = { width: 48, height: 24 };
const CHECK_SHA256 = "36e1e20749e53bdfa7347f1e4f8ee2c4f401c079bca16851dec5352364e0cac7";
const PLATE = new Uint8Array(
  readFileSync(
    fileURLToPath(
      new URL("../../../src/reports/header-image/assets/plate-clean.png", import.meta.url),
    ),
  ),
);

const HEADER = ["acme-co-header.jpg", "image/jpeg", "acme-co-header"] as const;
const CHECK = ["check.png", "image/png", "rd-check-png"] as const;
const EXPECTED: Record<string, ReadonlyArray<readonly [string, string, string]>> = {
  Maintenance: [HEADER, CHECK],
  Testing: [HEADER, CHECK],
  Launch: [HEADER],
  Announcement: [HEADER],
};

const SIGNATURES = signatures.types as Record<string, number[]>;

const site = makeWebsiteRow({
  id: "recSITE",
  name: "Acme Co",
  url: "https://acme.example.com",
  status: "maintained",
});

function report(reportType: string): ReportRow {
  return {
    id: "recREP",
    reportId: `ACME-${reportType}`,
    siteId: "recSITE",
    reportType,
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
  } as ReportRow;
}

async function signature(bytes: Uint8Array): Promise<number[]> {
  const raw = await sharp(Buffer.from(bytes))
    .resize(GRID.width, GRID.height, { fit: "fill" })
    .removeAlpha()
    .raw()
    .toBuffer();
  return [...raw];
}

const TYPES = ["Maintenance", "Testing", "Launch", "Announcement"] as const;

describe.each(TYPES)("the images a %s email sends", (type) => {
  it("attaches the same images, in the same order", async () => {
    const r = await renderReportFromRow(site, report(type), PLATE);
    expect(r.attachments.map((a) => [a.filename, a.contentType, a.inlineContentId])).toEqual(
      EXPECTED[type],
    );
  });

  it("attaches the check with its exact bytes, when it attaches one", async () => {
    const r = await renderReportFromRow(site, report(type), PLATE);
    const check = r.attachments.find((a) => a.inlineContentId === "rd-check-png");
    if (!EXPECTED[type]!.includes(CHECK)) {
      expect(check).toBeUndefined();
      return;
    }
    const bytes = Buffer.from(check!.content as string, "base64");
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(CHECK_SHA256);
  });

  it("sends the header it previews, decoded as a 1200 by 1600 JPEG", async () => {
    const r = await renderReportFromRow(site, report(type), PLATE);
    const header = r.attachments.find((a) => a.inlineContentId === "acme-co-header");
    expect(Buffer.from(header!.content as string, "base64")).toEqual(Buffer.from(r.previewHeader));
    const meta = await sharp(Buffer.from(r.previewHeader)).metadata();
    expect({ format: meta.format, width: meta.width, height: meta.height }).toEqual({
      format: "jpeg",
      width: 1200,
      height: 1600,
    });
  });

  it("matches its coarse pixel signature within the tolerance", async () => {
    const r = await renderReportFromRow(site, report(type), PLATE);
    const got = await signature(r.previewHeader);
    const want = SIGNATURES[type]!;
    expect(got).toHaveLength(want.length);
    let worst = 0;
    for (let i = 0; i < got.length; i++) worst = Math.max(worst, Math.abs(got[i]! - want[i]!));
    expect(worst).toBeLessThanOrEqual(TOLERANCE);
  });
});

describe("the four headers are told apart by their signatures", () => {
  it("every pair differs by more than twice the tolerance", () => {
    for (let i = 0; i < TYPES.length; i++) {
      for (let j = i + 1; j < TYPES.length; j++) {
        const a = SIGNATURES[TYPES[i]!]!;
        const b = SIGNATURES[TYPES[j]!]!;
        let worst = 0;
        for (let k = 0; k < a.length; k++) worst = Math.max(worst, Math.abs(a[k]! - b[k]!));
        expect(worst, `${TYPES[i]} vs ${TYPES[j]}`).toBeGreaterThan(2 * TOLERANCE);
      }
    }
  });
});
