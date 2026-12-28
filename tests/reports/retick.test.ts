import { describe, it, expect } from "vitest";
import { retickEvidence } from "../../src/reports/retick.js";
import { approveBlockers } from "../../src/reports/preflight.js";
import type { PageIndexing } from "../../src/reports/search/client.js";
import { makeWebsiteRow } from "../_helpers/website-row.js";
import type { ReportRow } from "../../src/reports/report-fields.js";
import type { EvidenceRecord } from "../../src/reports/auto-tick.js";

const NOW = new Date("2026-09-28T12:00:00.000Z");
const CHECKED = "2026-09-27T13:40:57.211Z";
const GOOGLE = "Maint: Google Indexed";
const GATING = [
  "Maint: Deploy & Function Health",
  "Maint: CMS Checked",
  "Maint: Domain, DNS & SSL",
  "Maint: Google Indexed",
  "Maint: Security Updates",
  "Maint: Uptime Checked",
];
const NOT_MEASURED: EvidenceRecord = {
  result: "unknown",
  checkedAt: null,
  note: "Not yet measured",
};

const SITE = makeWebsiteRow({
  url: "https://acme.com",
  pointOfContact: "client@acme.com",
  reddoorContact: "tim@reddoorla.com",
  headerImage: { url: "https://x/p.jpg", filename: "p.jpg", type: "image/jpeg" },
  netlifyId: "n1",
  deployStatus: "ready",
  deployCheckedAt: CHECKED,
  functionHealth: "pass",
  cmsReachable: "pass",
  functionHealthCheckedAt: CHECKED,
  certDaysRemaining: 80,
  domainCheckedAt: CHECKED,
  securityVulnsCritical: 0,
  securityVulnsHigh: 0,
  lastSecurityAuditAt: CHECKED,
  reachableOk: "pass",
  browserCheckedAt: CHECKED,
});

function frozen(over: Partial<ReportRow> = {}): ReportRow {
  return {
    id: "recREP",
    reportId: "Acme Co — Maintenance — 2026-09-17",
    siteId: SITE.id,
    reportType: "Maintenance",
    lighthouse: { performance: 91, accessibility: 100, bestPractices: 96, seo: 100 },
    sentAt: null,
    approvedToSend: false,
    sendOverride: false,
    overrideReason: null,
    checklist: Object.fromEntries(GATING.map((f) => [f, false])),
    autoEvidence: Object.fromEntries(GATING.map((f) => [f, NOT_MEASURED])),
    ...over,
  } as ReportRow;
}

describe("retickEvidence (#890)", () => {
  it("turns a draft frozen before its site was measured into an approvable one", () => {
    const before = frozen();
    expect(approveBlockers(SITE, before).filter((f) => f.check === "health-gate")).toHaveLength(6);

    const out = retickEvidence(SITE, before, NOW, {
      value: {
        foundOnPage1: false,
        position: null,
        propertyFound: true,
        indexing: { state: "indexed", detail: "Submitted and indexed" },
      },
      softFailed: false,
      notConfigured: false,
    });
    expect(out.status).toBe("reticked");
    if (out.status !== "reticked") return;
    expect(out.changed.sort()).toEqual([...GATING].sort());
    expect(out.ticked.sort()).toEqual([...GATING].sort());
    for (const f of GATING) {
      expect(out.autoEvidence[f]!.result).toBe("pass");
      expect(out.checklist[f]).toBe(true);
    }
    expect(approveBlockers(SITE, { ...before, ...out })).toEqual([]);
  });

  it("reports unchanged when the stored evidence already matches current health", () => {
    const first = retickEvidence(SITE, frozen(), NOW);
    if (first.status !== "reticked") throw new Error("expected a re-tick");
    const again = frozen({ autoEvidence: first.autoEvidence, checklist: first.checklist });
    expect(retickEvidence(SITE, again, NOW)).toEqual({ status: "unchanged" });
  });

  it("locks an approved report and a sent one", () => {
    expect(retickEvidence(SITE, frozen({ approvedToSend: true }), NOW)).toEqual({
      status: "locked",
    });
    expect(retickEvidence(SITE, frozen({ sentAt: "2026-09-20T09:23:00.000Z" }), NOW)).toEqual({
      status: "locked",
    });
  });

  it("keeps the draft-time Google Indexed record, which only a draft can measure", () => {
    const google: EvidenceRecord = { result: "pass", checkedAt: CHECKED, note: "Page 1 on Google" };
    const out = retickEvidence(
      SITE,
      frozen({
        reportType: "Testing",
        autoEvidence: { ...frozen().autoEvidence, [GOOGLE]: google },
      }),
      NOW,
    );
    if (out.status !== "reticked") throw new Error("expected a re-tick");
    expect(out.autoEvidence[GOOGLE]).toEqual(google);
    expect(out.changed).not.toContain(GOOGLE);
  });

  it("records a regression honestly and never un-ticks a box", () => {
    const passing = retickEvidence(SITE, frozen(), NOW);
    if (passing.status !== "reticked") throw new Error("expected a re-tick");
    const broken = makeWebsiteRow({ ...SITE, securityVulnsHigh: 2 });
    const out = retickEvidence(
      broken,
      frozen({ autoEvidence: passing.autoEvidence, checklist: passing.checklist }),
      NOW,
    );
    if (out.status !== "reticked") throw new Error("expected a re-tick");
    expect(out.changed).toEqual(["Maint: Security Updates"]);
    expect(out.autoEvidence["Maint: Security Updates"]!.result).toBe("fail");
    expect(out.ticked).toEqual([]);
    expect(out.checklist["Maint: Security Updates"]).toBe(true);
  });

  it("ticks only boxes whose evidence changed, leaving an unticked unchanged box alone", () => {
    const passing = retickEvidence(SITE, frozen(), NOW);
    if (passing.status !== "reticked") throw new Error("expected a re-tick");
    const broken = makeWebsiteRow({ ...SITE, securityVulnsHigh: 2 });
    const out = retickEvidence(
      broken,
      frozen({
        autoEvidence: passing.autoEvidence,
        checklist: { ...passing.checklist, "Maint: CMS Checked": false },
      }),
      NOW,
    );
    if (out.status !== "reticked") throw new Error("expected a re-tick");
    expect(out.checklist["Maint: CMS Checked"]).toBe(false);
  });

  it("degrades to unknown when the site's audits have gone stale", () => {
    const later = new Date("2026-10-05T12:00:00.000Z");
    const out = retickEvidence(SITE, frozen(), later);
    if (out.status !== "reticked") throw new Error("expected a re-tick");
    for (const f of GATING) expect(out.autoEvidence[f]!.result).toBe("unknown");
    expect(out.ticked).toEqual([]);
  });
});

describe("retickEvidence — a refresh that re-measured Google Indexed", () => {
  const MEASURED = (value: {
    foundOnPage1: boolean;
    position: number | null;
    propertyFound: boolean;
    indexing?: PageIndexing;
  }) => ({ value, softFailed: false, notConfigured: false });
  const INDEXED: PageIndexing = { state: "indexed", detail: "Submitted and indexed" };
  const SOFT_FAIL = { value: null, softFailed: true, notConfigured: false };
  const testing = (over: Partial<ReportRow> = {}) =>
    frozen({
      reportType: "Testing",
      autoEvidence: { ...frozen().autoEvidence, [GOOGLE]: NOT_MEASURED },
      checklist: { ...frozen().checklist, [GOOGLE]: false },
      ...over,
    });

  it("replaces 'Not yet measured' with an indexed pass, ticks it, and carries both search columns", () => {
    const out = retickEvidence(
      SITE,
      testing(),
      NOW,
      MEASURED({ foundOnPage1: true, position: 2, propertyFound: true, indexing: INDEXED }),
    );
    if (out.status !== "reticked") throw new Error("expected a re-tick");
    expect(out.autoEvidence[GOOGLE]).toEqual({
      result: "pass",
      checkedAt: NOW.toISOString(),
      note: "Home page is in Google's index (Submitted and indexed); brand search #2",
    });
    expect(out.ticked).toContain(GOOGLE);
    expect(out.search).toEqual({ searchFoundPage1: true, searchPosition: 2 });
  });

  it("records a home page Google left out as a fail, with found=false and no position", () => {
    const out = retickEvidence(
      SITE,
      testing(),
      NOW,
      MEASURED({
        foundOnPage1: false,
        position: 14,
        propertyFound: true,
        indexing: { state: "not-indexed", detail: "Crawled - currently not indexed" },
      }),
    );
    if (out.status !== "reticked") throw new Error("expected a re-tick");
    expect(out.autoEvidence[GOOGLE]!.result).toBe("fail");
    expect(out.checklist[GOOGLE]).toBe(false);
    expect(out.search).toEqual({ searchFoundPage1: false, searchPosition: null });
  });

  it("writes NULL, not 0, when no Search Console property matched", () => {
    const out = retickEvidence(
      SITE,
      testing(),
      NOW,
      MEASURED({ foundOnPage1: false, position: null, propertyFound: false }),
    );
    if (out.status !== "reticked") throw new Error("expected a re-tick");
    expect(out.autoEvidence[GOOGLE]!.result).toBe("unknown");
    expect(out.search).toEqual({ searchFoundPage1: null, searchPosition: null });
  });

  it("never records a soft-fail as a pass, and writes no search columns for it", () => {
    const out = retickEvidence(SITE, testing(), NOW, SOFT_FAIL);
    if (out.status !== "reticked") throw new Error("expected a re-tick");
    expect(out.autoEvidence[GOOGLE]).toEqual({
      result: "unknown",
      checkedAt: NOW.toISOString(),
      note: expect.stringMatching(/^Search Console unavailable this run: /),
    });
    expect(out.checklist[GOOGLE]).toBe(false);
    expect(out.search).toBeNull();
  });

  it("clears the block on a refresh once the site is taken off Search Console", () => {
    const out = retickEvidence(
      makeWebsiteRow({ ...SITE, acceptedWatchConditions: ["no search console"] }),
      testing(),
      NOW,
    );
    if (out.status !== "reticked") throw new Error("expected a re-tick");
    expect(out.autoEvidence[GOOGLE]!.result).toBe("n/a");
    expect(out.search).toBeNull();
  });

  it("a stored n/a does not outlive the opt-out it stands for (#2456)", () => {
    const optedOut = testing({
      autoEvidence: {
        ...frozen().autoEvidence,
        [GOOGLE]: { result: "n/a", checkedAt: CHECKED, note: "stored" },
      },
    });
    const google = (over: Partial<typeof SITE>) => {
      const out = retickEvidence(makeWebsiteRow({ ...SITE, ...over }), optedOut, NOW);
      if (out.status !== "reticked") throw new Error("expected a re-tick");
      return out.autoEvidence[GOOGLE]!;
    };
    const enrolled = google({ searchConsoleProperty: "sc-domain:acme.com" });
    expect(enrolled.result).toBe("unknown");
    expect(enrolled.note).toContain("press “refresh preview”");
    const bare = google({ searchConsoleProperty: null, searchQuery: null, ga4PropertyId: null });
    expect(bare.result).toBe("unknown");
    expect(bare.note).toContain("no search settings");
    expect(google({ acceptedWatchConditions: ["no search console"] }).result).toBe("n/a");
  });

  it("a pass becomes a fail once Google leaves the page out, and an opt-out clears a fail", () => {
    const stored = (result: "pass" | "fail") =>
      testing({
        autoEvidence: {
          ...frozen().autoEvidence,
          [GOOGLE]: { result, checkedAt: CHECKED, note: "stored" },
        },
      });
    const left = retickEvidence(
      SITE,
      stored("pass"),
      NOW,
      MEASURED({
        foundOnPage1: true,
        position: 1,
        propertyFound: true,
        indexing: { state: "not-indexed", detail: "Excluded by 'noindex' tag" },
      }),
    );
    if (left.status !== "reticked") throw new Error("expected a re-tick");
    expect(left.autoEvidence[GOOGLE]!.result).toBe("fail");

    for (const was of ["fail", "pass"] as const) {
      const off = retickEvidence(
        makeWebsiteRow({ ...SITE, acceptedWatchConditions: ["no search console"] }),
        stored(was),
        NOW,
      );
      if (off.status !== "reticked") throw new Error("expected a re-tick");
      expect(off.autoEvidence[GOOGLE]!.result).toBe("n/a");
    }
  });

  it("keeps a drafted verdict when the re-measure comes back unknown", () => {
    const google: EvidenceRecord = { result: "pass", checkedAt: CHECKED, note: "Page 1 on Google" };
    for (const signal of [
      SOFT_FAIL,
      { value: null, softFailed: false, notConfigured: true },
      MEASURED({ foundOnPage1: false, position: null, propertyFound: false }),
    ]) {
      const out = retickEvidence(
        SITE,
        testing({ autoEvidence: { ...frozen().autoEvidence, [GOOGLE]: google } }),
        NOW,
        signal,
      );
      if (out.status !== "reticked") throw new Error("expected a re-tick");
      expect(out.autoEvidence[GOOGLE]).toEqual(google);
      expect(out.search).toBeNull();
    }
  });

  it("stays locked for an approved or a sent report, whatever the signal says", () => {
    const pass = MEASURED({
      foundOnPage1: true,
      position: 2,
      propertyFound: true,
      indexing: INDEXED,
    });
    expect(retickEvidence(SITE, testing({ approvedToSend: true }), NOW, pass)).toEqual({
      status: "locked",
    });
    expect(
      retickEvidence(SITE, testing({ sentAt: "2026-09-20T09:23:00.000Z" }), NOW, pass),
    ).toEqual({ status: "locked" });
  });
});
