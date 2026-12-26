import { describe, it, expect } from "vitest";
import {
  dataUri,
  headerCidFor,
  headerCidsIn,
  referencesCid,
  resolvePreviewImages,
} from "../../src/reports/preview-images.js";
import { renderReportHtml } from "../../src/reports/render.js";
import { renderReportEmail, type PreparedHeader } from "../../src/reports/send/render-email.js";
import { ALL_CHECKLIST_FIELDS } from "../../src/reports/checklist.js";
import type { ReportData, ReportType } from "../../src/reports/types.js";

/**
 * 2026-12-16: the dashboard preview swaps the body's `cid:` images, which a
 * browser cannot load, for `data:` URIs. The endpoint's own test drives it with
 * a real database; these pin the rewrite's edges.
 */
describe("resolvePreviewImages", () => {
  const SOURCES = new Map([
    ["acme-header", "data:image/jpeg;base64,AAA"],
    ["rd-check-png", "data:image/png;base64,BBB"],
  ]);

  it("replaces every known cid, in every attribute it appears in", () => {
    const html =
      '<img src="cid:acme-header"><img src="cid:rd-check-png" alt="✓"><img src=\'cid:rd-check-png\'>';
    expect(resolvePreviewImages(html, SOURCES)).toBe(
      '<img src="data:image/jpeg;base64,AAA"><img src="data:image/png;base64,BBB" alt="✓"><img src=\'data:image/png;base64,BBB\'>',
    );
  });

  it("leaves an unknown cid exactly as it is", () => {
    const html = '<img src="cid:mystery"><img src="cid:acme-header">';
    expect(resolvePreviewImages(html, SOURCES)).toBe(
      '<img src="cid:mystery"><img src="data:image/jpeg;base64,AAA">',
    );
  });

  it("matches an id whole, never as the prefix of a longer one", () => {
    const html = '<img src="cid:acme-header2">';
    expect(resolvePreviewImages(html, SOURCES)).toBe(html);
  });

  it("changes nothing when there are no sources", () => {
    const html = '<img src="cid:acme-header">';
    expect(resolvePreviewImages(html, new Map())).toBe(html);
  });
});

const HEADER: PreparedHeader = {
  bytes: new Uint8Array([1, 2, 3]),
  contentType: "image/jpeg",
  displayWidth: 600,
  displayHeight: 200,
  placeholderColor: "#eee",
};

describe("commentary that names a cid (2026-12-26)", () => {
  const SOURCES = new Map([["rd-check-png", "data:image/png;base64,BBB"]]);
  // Commentary is HTML-escaped, so a typed src="…" arrives with &quot; and no quote.
  const TEXT =
    "Check cid:rd-check-png here, or src=&quot;cid:rd-check-png&quot;, src=cid:rd-check-png or url(cid:rd-check-png) as text.";

  it("leaves a cid named in commentary text alone, and attaches nothing for it", () => {
    expect(resolvePreviewImages(`<p>${TEXT}</p>`, SOURCES)).toBe(`<p>${TEXT}</p>`);
    expect(referencesCid(`<p>${TEXT}</p>`, "rd-check-png")).toBe(false);
    expect(referencesCid('<p>src="cid:rd-check-png"</p>', "rd-check-png")).toBe(true);
  });

  it("still resolves a real image src, in any case of the attribute name", () => {
    expect(resolvePreviewImages('<img SRC="cid:rd-check-png">', SOURCES)).toBe(
      '<img SRC="data:image/png;base64,BBB">',
    );
  });

  // With every row `n/a` a Testing report draws no check, so the commentary is the
  // only place its cid appears.
  it("attaches no check when only the commentary names it", async () => {
    const { attachments, html } = await renderReportEmail(
      reportFixture("Testing", {
        commentary: 'Check src="cid:rd-check-png", src=cid:rd-check-png and url(cid:rd-check-png).',
        checklistEvidence: Object.fromEntries(
          ALL_CHECKLIST_FIELDS.map((f) => [f, { result: "n/a", source: "test", at: "2026-12-01" }]),
        ) as unknown as NonNullable<ReportData["checklistEvidence"]>,
      }),
      { header: HEADER, cidName: "acme-co-header" },
    );
    expect(html).toContain("src=cid:rd-check-png");
    expect(attachments.map((a) => a.inlineContentId)).toEqual(["acme-co-header"]);
    expect(resolvePreviewImages(html, SOURCES)).toBe(html);
  });

  it("still attaches and resolves the real check on a Maintenance report with that commentary", async () => {
    const { attachments, html } = await renderReportEmail(
      reportFixture("Maintenance", { commentary: TEXT, checklistEvidence: undefined }),
      { header: HEADER, cidName: "acme-co-header" },
    );
    expect(attachments.map((a) => a.inlineContentId)).toContain("rd-check-png");
    const resolved = resolvePreviewImages(html, SOURCES);
    expect(resolved).toContain('src="data:image/png;base64,BBB"');
    expect(resolved).toContain("Check cid:rd-check-png here");
  });
});

/** Every `cid:` a report type renders sits in an quoted image src, so the
 *  anchored match finds each one. A new cid placed anywhere else fails here. */
describe("every cid a report renders is an image src", () => {
  const TYPES: ReportType[] = ["Maintenance", "Testing", "Launch", "Announcement"];
  for (const type of TYPES) {
    it(`holds for ${type}`, async () => {
      const { html } = await renderReportHtml(reportFixture(type));
      const all = html.match(/cid:/gi)?.length ?? 0;
      const loaded = html.match(/\bsrc\s*=\s*["']cid:/gi)?.length ?? 0;
      expect(loaded).toBe(all);
    });
  }
});

function reportFixture(type: ReportType, over: Partial<ReportData> = {}): ReportData {
  return {
    siteName: "Acme Co",
    siteUrl: "https://acme.example.com",
    reportType: type,
    completedOn: new Date("2026-12-01T00:00:00Z"),
    lighthouse: { performance: 90, accessibility: 100, bestPractices: 82, seo: 95 },
    lastTestedDate: null,
    commentary: null,
    headerImageCid: "acme-co-header",
    checklistEvidence: {},
    ...over,
  };
}

describe("headerCidsIn", () => {
  it("reads the header ids the body references, once each", () => {
    const html =
      '<img src="cid:old-name-header"><img src="cid:rd-check-png"><img src="cid:old-name-header">';
    expect(headerCidsIn(html)).toEqual(["old-name-header"]);
  });

  it("finds none in a body with no header", () => {
    expect(headerCidsIn('<img src="cid:rd-check-png">')).toEqual([]);
  });
});

describe("headerCidFor / dataUri", () => {
  it("names the header as the send does", () => {
    expect(headerCidFor("Julia Johnson")).toBe("julia-johnson-header");
    expect(headerCidFor("Roalson Interests, Inc.")).toBe("roalson-interests-inc-header");
  });

  it("encodes bytes as base64 under their type", () => {
    expect(dataUri("image/png", new Uint8Array([1, 2, 3]))).toBe("data:image/png;base64,AQID");
  });
});
