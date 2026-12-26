import type { PreviewHeader } from "../../../src/db/fleet-state.js";
import { describe, it, expect } from "vitest";
import {
  rerenderReport,
  formatRerenderResult,
  redatedRerenderDeps,
  type RerenderDeps,
} from "../../../src/reports/send/rerender.js";
import { makeWebsiteRow } from "../../_helpers/website-row.js";
import type { ReportRow } from "../../../src/reports/report-fields.js";

/**
 * On-demand refresh of a report's stored body (#539 Phase 4).
 *
 * The operator edits commentary, asks for a preview, and this regenerates the
 * body through the SAME renderer the send uses. It runs in Actions rather than
 * in a Netlify function on purpose: rendering needs sharp, a native module that
 * is not currently bundled into any function, and a design firm's preview has to
 * be pixel-exact rather than approximated to avoid it.
 */
const SITE = makeWebsiteRow({
  id: "recSITE",
  name: "Acme Co",
  headerImage: {
    url: "https://files.example/signed/plate.jpg",
    filename: "p.jpg",
    type: "image/jpeg",
  },
});

const NOW = new Date("2026-09-28T12:00:00.000Z");
const CHECKED = "2026-09-27T13:40:57.211Z";
const NOT_MEASURED = { result: "unknown", checkedAt: null, note: "Not yet measured" } as const;
const GATING = [
  "Maint: Deploy & Function Health",
  "Maint: CMS Checked",
  "Maint: Domain, DNS & SSL",
  "Maint: Security Updates",
  "Maint: Uptime Checked",
];

function report(over: Partial<ReportRow> = {}): ReportRow {
  return {
    id: "recREP",
    reportId: "ACME-M",
    siteId: "recSITE",
    reportType: "Maintenance",
    sentAt: null,
    approvedToSend: false,
    checklist: {},
    autoEvidence: {},
    ...over,
  } as ReportRow;
}

const MEASURED_SITE = makeWebsiteRow({
  ...SITE,
  url: "https://acme.com",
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

const FROZEN = report({
  autoEvidence: Object.fromEntries(GATING.map((f) => [f, NOT_MEASURED])),
});

function deps(over: Partial<RerenderDeps> = {}): RerenderDeps {
  return {
    getReport: async () => report(),
    getSite: async () => SITE,
    loadHeaderPlate: async () => ({ bytes: new Uint8Array([9, 9, 9]), generatedAt: "G1" }),
    render: async () => ({ html: "<html>rendered</html>" }),
    store: async () => true,
    storeEvidence: async () => true,
    storeScores: async () => true,
    now: () => NOW,
    ...over,
  };
}

describe("rerenderReport", () => {
  it("renders from the current row and stores the result", async () => {
    const stored: Array<{ id: string; html: string }> = [];
    const r = await rerenderReport(
      deps({ store: async (id, html) => stored.push({ id, html }) > 0 }),
      "recREP",
    );
    expect(r.status).toBe("rendered");
    expect(stored).toEqual([{ id: "recREP", html: "<html>rendered</html>" }]);
  });

  it("renders with the header plate stored in Turso", async () => {
    const seen: Uint8Array[] = [];
    const r = await rerenderReport(
      deps({
        render: async (_s, _r, plate) => {
          seen.push(plate);
          return { html: "x" };
        },
      }),
      "recREP",
    );
    expect(r).toMatchObject({ status: "rendered", headerSource: "turso" });
    expect(seen[0]).toEqual(new Uint8Array([9, 9, 9]));
  });

  it("is no-header when Turso has no plate, even if the site row still names an attachment", async () => {
    let rendered = false;
    let stored = false;
    const r = await rerenderReport(
      deps({
        loadHeaderPlate: async () => null,
        render: async () => {
          rendered = true;
          return { html: "x" };
        },
        store: async () => (stored = true),
      }),
      "recREP",
    );
    expect(SITE.headerImage).not.toBeNull();
    expect(r.status).toBe("no-header");
    expect(rendered).toBe(false);
    expect(stored).toBe(false);
  });

  it("REFUSES to re-render a report that has been sent", async () => {
    // The stored body of a sent report is the record of what the client
    // received. Regenerating it would overwrite that record with something the
    // client never saw — and today's data would not even reproduce it.
    let stored = false;
    const r = await rerenderReport(
      deps({
        getReport: async () => report({ sentAt: "2026-08-20T09:00:00.000Z" }),
        store: async () => (stored = true),
      }),
      "recREP",
    );
    expect(r.status).toBe("already-sent");
    expect(stored).toBe(false);
  });

  it("reports a site with no header image instead of rendering a broken one", async () => {
    const r = await rerenderReport(
      deps({
        getSite: async () => makeWebsiteRow({ id: "recSITE", name: "Acme Co", headerImage: null }),
        loadHeaderPlate: async () => null,
      }),
      "recREP",
    );
    expect(r.status).toBe("no-header");
  });

  it("returns not-found for an unknown report, and for a report whose site is missing", async () => {
    expect((await rerenderReport(deps({ getReport: async () => null }), "recNOPE")).status).toBe(
      "not-found",
    );
    expect((await rerenderReport(deps({ getSite: async () => null }), "recREP")).status).toBe(
      "not-found",
    );
  });
});

describe("rerenderReport — health evidence (#890)", () => {
  it("re-checks a frozen draft's evidence against current health, stores it, and renders from it", async () => {
    const written: Array<{ id: string; evidence: Record<string, { result: string }> }> = [];
    const rendered: ReportRow[] = [];
    const r = await rerenderReport(
      deps({
        getReport: async () => FROZEN,
        getSite: async () => MEASURED_SITE,
        storeEvidence: async (id, _c, evidence) => {
          written.push({ id, evidence });
          return true;
        },
        render: async (_s, rep) => {
          rendered.push(rep);
          return { html: "x" };
        },
      }),
      "recREP",
    );
    expect(r).toMatchObject({ status: "rendered", evidence: "reticked" });
    expect(written).toHaveLength(1);
    for (const f of GATING) expect(written[0]!.evidence[f]!.result).toBe("pass");
    expect(rendered[0]!.autoEvidence![GATING[0]!]!.result).toBe("pass");
  });

  it("never touches the evidence of an approved report", async () => {
    let wrote = false;
    const r = await rerenderReport(
      deps({
        getReport: async () => ({ ...FROZEN, approvedToSend: true }),
        getSite: async () => MEASURED_SITE,
        storeEvidence: async () => (wrote = true),
      }),
      "recREP",
    );
    expect(r).toMatchObject({ status: "rendered", evidence: "locked" });
    expect(wrote).toBe(false);
  });

  it("renders from the row it read when the conditional write matched nothing", async () => {
    const rendered: ReportRow[] = [];
    const r = await rerenderReport(
      deps({
        getReport: async () => FROZEN,
        getSite: async () => MEASURED_SITE,
        storeEvidence: async () => false,
        render: async (_s, rep) => {
          rendered.push(rep);
          return { html: "x" };
        },
      }),
      "recREP",
    );
    expect(r).toMatchObject({ status: "rendered", evidence: "not-written" });
    expect(rendered[0]!.autoEvidence![GATING[0]!]!.result).toBe("unknown");
  });

  it("names the evidence outcome on the machine-greppable line", () => {
    expect(
      formatRerenderResult({
        status: "rendered",
        reportId: "recREP",
        bytes: 10,
        headerSource: "turso",
        evidence: "reticked",
        search: "skipped",
        scores: "unchanged",
        scoresChange: null,
        lookup: "not-run",
        ga: "skipped",
        gaChange: null,
        leadsChange: null,
      }),
    ).toBe(
      "REPORT_RERENDER report=recREP status=rendered bytes=10 header=turso evidence=reticked search=skipped scores=unchanged lookup=not-run ga=skipped",
    );
  });
});

describe("rerenderReport — Google Indexed re-measure", () => {
  const ENROLLED = makeWebsiteRow({
    ...MEASURED_SITE,
    searchConsoleProperty: "https://acme.com/",
  });
  const GOOGLE = "Maint: Google Indexed";
  const TESTING = report({
    reportType: "Testing",
    periodStart: "2026-08-31",
    periodEnd: "2026-09-30",
    autoEvidence: { [GOOGLE]: NOT_MEASURED },
    checklist: { [GOOGLE]: false },
    searchFoundPage1: null,
    searchPosition: null,
  });
  const PAGE_1 = {
    value: {
      foundOnPage1: true,
      position: 2,
      propertyFound: true,
      indexing: { state: "indexed" as const, detail: "Submitted and indexed" },
    },
    softFailed: false,
    notConfigured: false,
  };

  it("measures an unapproved draft over its own period, stores evidence and columns together, and renders them", async () => {
    const calls: Array<[string, string]> = [];
    const written: Array<{ evidence: Record<string, { result: string }>; search: unknown }> = [];
    const rendered: ReportRow[] = [];
    const r = await rerenderReport(
      deps({
        getReport: async () => TESTING,
        getSite: async () => ENROLLED,
        measureSearch: async (_s, start, end) => {
          calls.push([start.toISOString().slice(0, 10), end.toISOString().slice(0, 10)]);
          return PAGE_1;
        },
        storeEvidence: async (_id, _c, evidence, search) => {
          written.push({ evidence, search });
          return true;
        },
        render: async (_s, rep) => {
          rendered.push(rep);
          return { html: "x" };
        },
      }),
      "recREP",
    );
    expect(r).toMatchObject({ status: "rendered", evidence: "reticked", search: "measured" });
    expect(calls).toEqual([["2026-08-31", "2026-09-30"]]);
    expect(written[0]!.evidence[GOOGLE]!.result).toBe("pass");
    expect(written[0]!.search).toEqual({ searchFoundPage1: true, searchPosition: 2 });
    expect(rendered[0]!.searchFoundPage1).toBe(true);
    expect(rendered[0]!.searchPosition).toBe(2);
    expect(rendered[0]!.checklist[GOOGLE]).toBe(true);
  });

  it("never measures an approved report", async () => {
    let measured = false;
    const r = await rerenderReport(
      deps({
        getReport: async () => ({ ...TESTING, approvedToSend: true }),
        getSite: async () => ENROLLED,
        measureSearch: async () => {
          measured = true;
          return PAGE_1;
        },
      }),
      "recREP",
    );
    expect(r).toMatchObject({ status: "rendered", evidence: "locked", search: "skipped" });
    expect(measured).toBe(false);
  });

  it("never measures a site that opted out of Search Console", async () => {
    let measured = false;
    const r = await rerenderReport(
      deps({
        getReport: async () => TESTING,
        getSite: async () =>
          makeWebsiteRow({ ...ENROLLED, acceptedWatchConditions: ["no search console"] }),
        measureSearch: async () => {
          measured = true;
          return PAGE_1;
        },
      }),
      "recREP",
    );
    expect(r).toMatchObject({ status: "rendered", search: "skipped" });
    expect(measured).toBe(false);
  });

  it("stores a soft-fail as unknown and leaves the search columns alone", async () => {
    const written: Array<{ evidence: Record<string, { result: string }>; search: unknown }> = [];
    const r = await rerenderReport(
      deps({
        getReport: async () => TESTING,
        getSite: async () => ENROLLED,
        measureSearch: async () => ({ value: null, softFailed: true, notConfigured: false }),
        storeEvidence: async (_id, _c, evidence, search) => {
          written.push({ evidence, search });
          return true;
        },
      }),
      "recREP",
    );
    expect(r).toMatchObject({ status: "rendered", search: "unavailable" });
    expect(written[0]!.evidence[GOOGLE]!.result).toBe("unknown");
    expect(written[0]!.search).toBeNull();
  });

  it("never measures a report with no period, which would query an empty 1970 window", async () => {
    let measured = false;
    const r = await rerenderReport(
      deps({
        getReport: async () => ({ ...TESTING, periodStart: null }),
        getSite: async () => ENROLLED,
        measureSearch: async () => {
          measured = true;
          return PAGE_1;
        },
      }),
      "recREP",
    );
    expect(r).toMatchObject({ status: "rendered", search: "skipped" });
    expect(measured).toBe(false);
  });

  it("says unavailable, not measured, when the environment has no Search Console credentials", async () => {
    const r = await rerenderReport(
      deps({
        getReport: async () => TESTING,
        getSite: async () => ENROLLED,
        measureSearch: async () => ({ value: null, softFailed: false, notConfigured: true }),
      }),
      "recREP",
    );
    expect(r).toMatchObject({ status: "rendered", search: "unavailable" });
  });

  it("names the search outcome on the no-header line too", () => {
    expect(
      formatRerenderResult({
        status: "no-header",
        reportId: "recREP",
        evidence: "unchanged",
        search: "unavailable",
        scores: "site-missing",
        scoresChange: null,
        lookup: "not-run",
        ga: "skipped",
        gaChange: null,
        leadsChange: null,
      }),
    ).toBe(
      "REPORT_RERENDER report=recREP status=no-header evidence=unchanged search=unavailable scores=site-missing lookup=not-run ga=skipped",
    );
  });

  it("names the search outcome on the machine-greppable line", () => {
    expect(
      formatRerenderResult({
        status: "rendered",
        reportId: "recREP",
        bytes: 10,
        headerSource: "turso",
        evidence: "reticked",
        search: "measured",
        scores: "unchanged",
        scoresChange: null,
        lookup: "not-run",
        ga: "skipped",
        gaChange: null,
        leadsChange: null,
      }),
    ).toBe(
      "REPORT_RERENDER report=recREP status=rendered bytes=10 header=turso evidence=reticked search=measured scores=unchanged lookup=not-run ga=skipped",
    );
  });
});

describe("rerenderReport — Lighthouse scores (P1-34)", () => {
  const STORED = { performance: 93, accessibility: 100, bestPractices: 78, seo: 100 };
  const LIVE_SITE = makeWebsiteRow({
    ...SITE,
    pScore: 100,
    rScore: 100,
    bpScore: 100,
    seoScore: 100,
  });

  it("writes the site row's current scores to an unsent, unapproved report and renders with them", async () => {
    const written: Array<{ id: string; scores: unknown }> = [];
    const rendered: ReportRow[] = [];
    const r = await rerenderReport(
      deps({
        getReport: async () => report({ lighthouse: STORED }),
        getSite: async () => LIVE_SITE,
        storeScores: async (id, scores) => {
          written.push({ id, scores });
          return true;
        },
        render: async (_s, rep) => {
          rendered.push(rep);
          return { html: "x" };
        },
      }),
      "recREP",
    );
    const live = { performance: 100, accessibility: 100, bestPractices: 100, seo: 100 };
    expect(written).toEqual([{ id: "recREP", scores: live }]);
    expect(rendered[0]!.lighthouse).toEqual(live);
    expect(r).toMatchObject({
      status: "rendered",
      scores: "refreshed",
      scoresChange: "p:93→100,bp:78→100",
    });
  });

  it("names the score change on the machine-greppable line", () => {
    expect(
      formatRerenderResult({
        status: "rendered",
        reportId: "recREP",
        bytes: 10,
        headerSource: "turso",
        evidence: "unchanged",
        search: "skipped",
        scores: "refreshed",
        scoresChange: "bp:78→100",
        lookup: "not-run",
        ga: "skipped",
        gaChange: null,
        leadsChange: null,
      }),
    ).toBe(
      "REPORT_RERENDER report=recREP status=rendered bytes=10 header=turso evidence=unchanged search=skipped scores=refreshed scores_change=bp:78→100 lookup=not-run ga=skipped",
    );
  });

  it("never touches the scores of an approved report", async () => {
    let wrote = false;
    const rendered: ReportRow[] = [];
    const r = await rerenderReport(
      deps({
        getReport: async () => report({ lighthouse: STORED, approvedToSend: true }),
        getSite: async () => LIVE_SITE,
        storeScores: async () => (wrote = true),
        render: async (_s, rep) => {
          rendered.push(rep);
          return { html: "x" };
        },
      }),
      "recREP",
    );
    expect(wrote).toBe(false);
    expect(rendered[0]!.lighthouse).toEqual(STORED);
    expect(r).toMatchObject({ status: "rendered", scores: "locked", scoresChange: null });
  });

  it("leaves the stored scores alone, and says so, when the site row is missing a score", async () => {
    let wrote = false;
    const rendered: ReportRow[] = [];
    const r = await rerenderReport(
      deps({
        getReport: async () => report({ lighthouse: STORED }),
        getSite: async () => makeWebsiteRow({ ...LIVE_SITE, bpScore: null }),
        storeScores: async () => (wrote = true),
        render: async (_s, rep) => {
          rendered.push(rep);
          return { html: "x" };
        },
      }),
      "recREP",
    );
    expect(wrote).toBe(false);
    expect(rendered[0]!.lighthouse).toEqual(STORED);
    expect(r).toMatchObject({ status: "rendered", scores: "site-missing", scoresChange: null });
  });

  it("fills a row whose stored scores read as none, and says so once", async () => {
    let wrote = false;
    const r = await rerenderReport(
      deps({
        getReport: async () => report({ lighthouse: null }),
        getSite: async () => LIVE_SITE,
        storeScores: async () => (wrote = true),
      }),
      "recREP",
    );
    expect(wrote).toBe(true);
    expect(r).toMatchObject({
      status: "rendered",
      scores: "refreshed",
      scoresChange: "none→p:100,a:100,bp:100,seo:100",
    });
  });

  it("writes nothing when the stored scores already match the site row", async () => {
    let wrote = false;
    const live = { performance: 100, accessibility: 100, bestPractices: 100, seo: 100 };
    const r = await rerenderReport(
      deps({
        getReport: async () => report({ lighthouse: live }),
        getSite: async () => LIVE_SITE,
        storeScores: async () => (wrote = true),
      }),
      "recREP",
    );
    expect(wrote).toBe(false);
    expect(r).toMatchObject({ status: "rendered", scores: "unchanged", scoresChange: null });
  });

  it("renders the scores it read when the conditional write matched nothing", async () => {
    const rendered: ReportRow[] = [];
    const r = await rerenderReport(
      deps({
        getReport: async () => report({ lighthouse: STORED }),
        getSite: async () => LIVE_SITE,
        storeScores: async () => false,
        render: async (_s, rep) => {
          rendered.push(rep);
          return { html: "x" };
        },
      }),
      "recREP",
    );
    expect(rendered[0]!.lighthouse).toEqual(STORED);
    expect(r).toMatchObject({ status: "rendered", scores: "not-written", scoresChange: null });
  });

  it("refreshes the scores before naming a missing header, as the evidence does", async () => {
    let wrote = false;
    const r = await rerenderReport(
      deps({
        getReport: async () => report({ lighthouse: STORED }),
        getSite: async () => LIVE_SITE,
        storeScores: async () => (wrote = true),
        loadHeaderPlate: async () => null,
      }),
      "recREP",
    );
    expect(wrote).toBe(true);
    expect(r).toMatchObject({
      status: "no-header",
      scores: "refreshed",
      scoresChange: "p:93→100,bp:78→100",
    });
  });
});

describe("rerenderReport — Search Console lookup write-back (P1-36)", () => {
  const ENROLLED = makeWebsiteRow({
    ...MEASURED_SITE,
    searchConsoleProperty: "https://acme.com/",
  });
  const TESTING = report({
    reportType: "Testing",
    periodStart: "2026-08-31",
    periodEnd: "2026-09-30",
  });
  const RESOLVED = {
    value: {
      foundOnPage1: true,
      position: 2,
      propertyFound: true,
      indexing: { state: "indexed" as const, detail: "Submitted and indexed" },
    },
    softFailed: false,
    notConfigured: false,
    lookup: { outcome: "resolved" as const, property: "https://www.acme.com/" },
  };
  const NO_PROPERTY = {
    value: { foundOnPage1: false, position: null, propertyFound: false },
    softFailed: false,
    notConfigured: false,
    lookup: { outcome: "no-property" as const, property: "https://www.acme.com/" },
  };
  const LOOKUP_COLUMNS = [
    "Search Console Outcome",
    "Search Console Resolved",
    "Search Console Checked At",
  ];

  function capture() {
    const writes: Array<{ siteId: string; fields: Record<string, unknown> }> = [];
    return {
      writes,
      storeLookup: async (siteId: string, fields: Record<string, unknown>) => {
        writes.push({ siteId, fields });
        return true;
      },
    };
  }

  it("writes all three lookup cells to the site's health row when the lookup ran", async () => {
    const { writes, storeLookup } = capture();
    const r = await rerenderReport(
      deps({
        getReport: async () => TESTING,
        getSite: async () => ENROLLED,
        measureSearch: async () => RESOLVED,
        storeLookup,
      }),
      "recREP",
    );
    expect(r).toMatchObject({ status: "rendered", search: "measured", lookup: "resolved" });
    expect(writes).toEqual([
      {
        siteId: "recSITE",
        fields: {
          "Search Console Outcome": "resolved",
          "Search Console Resolved": "https://www.acme.com/",
          "Search Console Checked At": NOW.toISOString(),
        },
      },
    ]);
  });

  it("records no-property with a null resolved cell, never the property it tried", async () => {
    const { writes, storeLookup } = capture();
    const r = await rerenderReport(
      deps({
        getReport: async () => TESTING,
        getSite: async () => ENROLLED,
        measureSearch: async () => NO_PROPERTY,
        storeLookup,
      }),
      "recREP",
    );
    expect(r).toMatchObject({ lookup: "no-property" });
    expect(writes[0]!.fields).toEqual({
      "Search Console Outcome": "no-property",
      "Search Console Resolved": null,
      "Search Console Checked At": NOW.toISOString(),
    });
  });

  it("writes nothing when the lookup did not run (no credentials), so the stored outcome stands", async () => {
    const { writes, storeLookup } = capture();
    const r = await rerenderReport(
      deps({
        getReport: async () => TESTING,
        getSite: async () => ENROLLED,
        measureSearch: async () => ({
          value: null,
          softFailed: false,
          notConfigured: true,
          lookup: null,
        }),
        storeLookup,
      }),
      "recREP",
    );
    expect(r).toMatchObject({ status: "rendered", search: "unavailable", lookup: "not-run" });
    expect(writes).toEqual([]);
  });

  it("writes nothing for a site not enrolled in Search Console", async () => {
    const { writes, storeLookup } = capture();
    let measured = false;
    const r = await rerenderReport(
      deps({
        getReport: async () => TESTING,
        getSite: async () =>
          makeWebsiteRow({ ...ENROLLED, acceptedWatchConditions: ["no search console"] }),
        measureSearch: async () => {
          measured = true;
          return RESOLVED;
        },
        storeLookup,
      }),
      "recREP",
    );
    expect(r).toMatchObject({ search: "skipped", lookup: "not-run" });
    expect(measured).toBe(false);
    expect(writes).toEqual([]);
  });

  it("runs the lookup alone for an approved report: the site row is written, the report is not", async () => {
    const { writes, storeLookup } = capture();
    let evidenceWritten = false;
    let scoresWritten = false;
    const r = await rerenderReport(
      deps({
        getReport: async () => ({ ...TESTING, approvedToSend: true }),
        getSite: async () => ENROLLED,
        measureSearch: async () => RESOLVED,
        storeEvidence: async () => (evidenceWritten = true),
        storeScores: async () => (scoresWritten = true),
        storeLookup,
      }),
      "recREP",
    );
    expect(r).toMatchObject({
      status: "rendered",
      evidence: "locked",
      search: "skipped",
      lookup: "resolved",
    });
    expect(evidenceWritten).toBe(false);
    expect(scoresWritten).toBe(false);
    expect(writes.map((w) => Object.keys(w.fields))).toEqual([LOOKUP_COLUMNS]);
  });

  it("never runs the lookup for an approved report on a site that opted out", async () => {
    const { writes, storeLookup } = capture();
    let measured = false;
    const r = await rerenderReport(
      deps({
        getReport: async () => ({ ...TESTING, approvedToSend: true }),
        getSite: async () =>
          makeWebsiteRow({ ...ENROLLED, acceptedWatchConditions: ["no search console"] }),
        measureSearch: async () => {
          measured = true;
          return RESOLVED;
        },
        storeLookup,
      }),
      "recREP",
    );
    expect(r).toMatchObject({ status: "rendered", lookup: "not-run" });
    expect(measured).toBe(false);
    expect(writes).toEqual([]);
  });

  it("never runs the lookup for an approved report with no period", async () => {
    const { writes, storeLookup } = capture();
    let measured = false;
    const r = await rerenderReport(
      deps({
        getReport: async () => ({ ...TESTING, approvedToSend: true, periodStart: null }),
        getSite: async () => ENROLLED,
        measureSearch: async () => {
          measured = true;
          return RESOLVED;
        },
        storeLookup,
      }),
      "recREP",
    );
    expect(r).toMatchObject({ status: "rendered", lookup: "not-run" });
    expect(measured).toBe(false);
    expect(writes).toEqual([]);
  });

  it("records the lookup even when the report has no header plate", async () => {
    const { writes, storeLookup } = capture();
    const r = await rerenderReport(
      deps({
        getReport: async () => ({ ...TESTING, approvedToSend: true }),
        getSite: async () => ENROLLED,
        loadHeaderPlate: async () => null,
        measureSearch: async () => RESOLVED,
        storeLookup,
      }),
      "recREP",
    );
    expect(r).toMatchObject({ status: "no-header", lookup: "resolved" });
    expect(writes).toHaveLength(1);
  });

  it("names a site with no health row, and a write that threw, instead of claiming the write", async () => {
    const missing = await rerenderReport(
      deps({
        getReport: async () => TESTING,
        getSite: async () => ENROLLED,
        measureSearch: async () => RESOLVED,
        storeLookup: async () => false,
      }),
      "recREP",
    );
    expect(missing).toMatchObject({ status: "rendered", lookup: "no-row" });
    const threw = await rerenderReport(
      deps({
        getReport: async () => TESTING,
        getSite: async () => ENROLLED,
        measureSearch: async () => RESOLVED,
        storeLookup: async () => {
          throw new Error("turso down");
        },
      }),
      "recREP",
    );
    expect(threw).toMatchObject({ status: "rendered", lookup: "write-failed" });
  });

  it("never touches the lookup of a sent report", async () => {
    const { writes, storeLookup } = capture();
    let measured = false;
    const r = await rerenderReport(
      deps({
        getReport: async () => ({ ...TESTING, sentAt: "2026-10-01T00:00:00.000Z" }),
        getSite: async () => ENROLLED,
        measureSearch: async () => {
          measured = true;
          return RESOLVED;
        },
        storeLookup,
      }),
      "recREP",
    );
    expect(r.status).toBe("already-sent");
    expect(measured).toBe(false);
    expect(writes).toEqual([]);
  });

  it("names the lookup outcome on the machine-greppable line", () => {
    expect(
      formatRerenderResult({
        status: "rendered",
        reportId: "recREP",
        bytes: 10,
        headerSource: "turso",
        evidence: "locked",
        search: "skipped",
        scores: "locked",
        scoresChange: null,
        lookup: "resolved",
        ga: "skipped",
        gaChange: null,
        leadsChange: null,
      }),
    ).toBe(
      "REPORT_RERENDER report=recREP status=rendered bytes=10 header=turso evidence=locked search=skipped scores=locked lookup=resolved ga=skipped",
    );
  });
});

describe("rerenderReport — analytics line (P1-73)", () => {
  // ERP's pending 2026-10 draft: activeUsers over its own period, stored before P1-73.
  const OLD = report({ gaUsersCurrent: 906, gaUsersPrevious: 898 });
  const VISITS = { current: 217, previous: 206 };

  it("re-measures an unsent, unapproved report's analytics as of now, stores them, and renders with them", async () => {
    const measuredAt: Date[] = [];
    const written: Array<{ id: string; visits: unknown }> = [];
    const rendered: ReportRow[] = [];
    const r = await rerenderReport(
      deps({
        getReport: async () => OLD,
        measureVisits: async (_site, now) => {
          measuredAt.push(now);
          return { value: VISITS };
        },
        storeVisits: async (id, visits) => {
          written.push({ id, visits });
          return true;
        },
        render: async (_s, rep) => {
          rendered.push(rep);
          return { html: "x" };
        },
      }),
      "recREP",
    );
    expect(measuredAt).toEqual([NOW]);
    expect(written).toEqual([{ id: "recREP", visits: VISITS }]);
    expect(rendered[0]).toMatchObject({ gaUsersCurrent: 217, gaUsersPrevious: 206 });
    expect(r).toMatchObject({ status: "rendered", ga: "refreshed", gaChange: "906/898→217/206" });
    expect(formatRerenderResult(r)).toMatch(/ ga=refreshed ga_change=906\/898→217\/206$/);
  });

  it("never re-measures an approved report: what was approved is what is sent", async () => {
    let measured = false;
    let written = false;
    const r = await rerenderReport(
      deps({
        getReport: async () => report({ ...OLD, approvedToSend: true }),
        measureVisits: async () => {
          measured = true;
          return { value: VISITS };
        },
        storeVisits: async () => (written = true),
      }),
      "recREP",
    );
    expect(measured).toBe(false);
    expect(written).toBe(false);
    expect(r).toMatchObject({ status: "rendered", ga: "locked", gaChange: null });
  });

  it("keeps the stored numbers when GA is unavailable, and says so", async () => {
    let written = false;
    const rendered: ReportRow[] = [];
    const r = await rerenderReport(
      deps({
        getReport: async () => OLD,
        measureVisits: async () => ({ value: null }),
        storeVisits: async () => (written = true),
        render: async (_s, rep) => {
          rendered.push(rep);
          return { html: "x" };
        },
      }),
      "recREP",
    );
    expect(written).toBe(false);
    expect(rendered[0]).toMatchObject({ gaUsersCurrent: 906, gaUsersPrevious: 898 });
    expect(r).toMatchObject({ ga: "unavailable" });
  });

  it("writes nothing when the numbers already match, and renders what it read when the write matched nothing", async () => {
    let writes = 0;
    const same = await rerenderReport(
      deps({
        getReport: async () => report({ gaUsersCurrent: 217, gaUsersPrevious: 206 }),
        measureVisits: async () => ({ value: VISITS }),
        storeVisits: async () => (writes++, true),
      }),
      "recREP",
    );
    expect(same).toMatchObject({ ga: "unchanged" });
    expect(writes).toBe(0);

    const rendered: ReportRow[] = [];
    const lost = await rerenderReport(
      deps({
        getReport: async () => OLD,
        measureVisits: async () => ({ value: VISITS }),
        storeVisits: async () => false,
        render: async (_s, rep) => {
          rendered.push(rep);
          return { html: "x" };
        },
      }),
      "recREP",
    );
    expect(lost).toMatchObject({ ga: "not-written", gaChange: null });
    expect(rendered[0]).toMatchObject({ gaUsersCurrent: 906 });
  });

  it("never measures a Launch report, whose email shows no analytics", async () => {
    let measured = false;
    const r = await rerenderReport(
      deps({
        getReport: async () => report({ reportType: "Launch" }),
        measureVisits: async () => ((measured = true), { value: VISITS }),
        storeVisits: async () => true,
      }),
      "recREP",
    );
    expect(measured).toBe(false);
    expect(r).toMatchObject({ ga: "skipped" });
  });

  it("is skipped when no GA fetch is wired", async () => {
    const r = await rerenderReport(deps({ getReport: async () => OLD }), "recREP");
    expect(r).toMatchObject({ ga: "skipped" });
  });
});

/**
 * P1-117: approving freezes the report. Approval can now come up to a week
 * before the send, so a refresh in between must change nothing a client sees:
 * every live source below has moved since the draft (health, Search Console,
 * Lighthouse, GA), and none of it reaches the stored row or the render. The
 * header plate is held separately, at draft time (draft-header-image.test.ts).
 */
describe("rerenderReport — P1-117 an approved report is frozen", () => {
  const GOOGLE = "Maint: Google Indexed";
  const APPROVED = report({
    reportType: "Testing",
    approvedToSend: true,
    approvedAt: "2026-09-27T18:00:00.000Z",
    dueOn: "2026-10-02",
    periodStart: "2026-08-31",
    periodEnd: "2026-09-27",
    lighthouse: { performance: 61, accessibility: 70, bestPractices: 80, seo: 90 },
    gaUsersCurrent: 100,
    gaUsersPrevious: 90,
    searchFoundPage1: false,
    searchPosition: null,
    autoEvidence: Object.fromEntries([...GATING, GOOGLE].map((f) => [f, NOT_MEASURED])),
    checklist: {},
  });
  const MOVED_SITE = makeWebsiteRow({
    ...MEASURED_SITE,
    searchConsoleProperty: "https://acme.com/",
    pScore: 99,
    rScore: 99,
    bpScore: 99,
    seoScore: 99,
  });

  it("a refresh after approval writes nothing to the report and renders exactly the approved row", async () => {
    const writes: string[] = [];
    const rendered: ReportRow[] = [];
    const before = structuredClone(APPROVED);
    const r = await rerenderReport(
      deps({
        getReport: async () => APPROVED,
        getSite: async () => MOVED_SITE,
        measureSearch: async () => ({
          value: { foundOnPage1: true, position: 1, propertyFound: true },
          softFailed: false,
          notConfigured: false,
        }),
        measureVisits: async () => ({ value: { current: 999, previous: 1 } }),
        storeEvidence: async () => (writes.push("evidence"), true),
        storeScores: async () => (writes.push("scores"), true),
        storeVisits: async () => (writes.push("ga"), true),
        render: async (_s, rep) => {
          rendered.push(rep);
          return { html: "x" };
        },
      }),
      "recREP",
    );
    expect(writes).toEqual([]);
    expect(rendered).toEqual([before]);
    expect(r).toMatchObject({
      status: "rendered",
      evidence: "locked",
      search: "skipped",
      scores: "locked",
      ga: "locked",
    });
  });
});

describe("redatedRerenderDeps (#2157)", () => {
  it("renders the row with the new due date and stores body and date through the conditional write", async () => {
    const rendered: Array<string | null> = [];
    const plainStores: string[] = [];
    const writes: Array<{ id: string; html: string }> = [];
    const bound = redatedRerenderDeps(
      deps({
        getReport: async () => report({ dueOn: "2026-06-01" }),
        render: async (_site, r) => {
          rendered.push(r.dueOn);
          return { html: `<p>${r.dueOn}</p>` };
        },
        store: async (id) => plainStores.push(id) > 0,
      }),
      "2026-06-02",
      async (id, html) => {
        writes.push({ id, html });
        return true;
      },
    );
    expect(bound.stored()).toBe(false);
    const r = await rerenderReport(bound.deps, "recREP");
    expect(r.status).toBe("rendered");
    expect(rendered).toEqual(["2026-06-02"]);
    expect(plainStores).toEqual([]);
    expect(writes).toEqual([{ id: "recREP", html: "<p>2026-06-02</p>" }]);
    expect(bound.stored()).toBe(true);
  });

  it("passes the rendered header through to the conditional write (2026-12-16)", async () => {
    const HEADER = new Uint8Array([9, 8, 7]);
    const headers: Array<PreviewHeader | null> = [];
    const bound = redatedRerenderDeps(
      deps({ render: async () => ({ html: "<p>x</p>", previewHeader: HEADER }) }),
      "2026-06-02",
      async (_id, _html, header) => {
        headers.push(header);
        return true;
      },
    );
    await rerenderReport(bound.deps, "recREP");
    expect(headers).toEqual([{ bytes: HEADER, plateAt: "G1" }]);
  });

  it("stores null for the header when the renderer gave none", async () => {
    const headers: Array<PreviewHeader | null> = [];
    const bound = redatedRerenderDeps(
      deps({ render: async () => ({ html: "<p>x</p>" }) }),
      "2026-06-02",
      async (_id, _html, header) => {
        headers.push(header);
        return true;
      },
    );
    await rerenderReport(bound.deps, "recREP");
    expect(headers).toEqual([null]);
  });

  it("says when the conditional write matched nothing", async () => {
    const bound = redatedRerenderDeps(deps(), "2026-06-02", async () => false);
    expect((await rerenderReport(bound.deps, "recREP")).status).toBe("rendered");
    expect(bound.stored()).toBe(false);
  });

  it("keeps a missing row missing", async () => {
    const bound = redatedRerenderDeps(
      deps({ getReport: async () => null }),
      "2026-06-02",
      async () => true,
    );
    expect((await rerenderReport(bound.deps, "recREP")).status).toBe("not-found");
    expect(bound.stored()).toBe(false);
  });
});

describe("rerenderReport — leads (P1-127)", () => {
  const OLD = report({ leadsCurrent: 3, leadsPrevious: 1 });
  const LEADS = { current: 7, previous: 4 };

  it("re-measures an unsent, unapproved report's leads as of now, stores them, and renders with them", async () => {
    const measuredAt: Date[] = [];
    const written: Array<{ id: string; leads: unknown }> = [];
    const rendered: ReportRow[] = [];
    await rerenderReport(
      deps({
        getReport: async () => OLD,
        measureLeads: async (_site, now) => {
          measuredAt.push(now);
          return LEADS;
        },
        storeLeads: async (id, leads) => {
          written.push({ id, leads });
          return true;
        },
        render: async (_s, rep) => {
          rendered.push(rep);
          return { html: "x" };
        },
      }),
      "recREP",
    );
    expect(measuredAt).toEqual([NOW]);
    expect(written).toEqual([{ id: "recREP", leads: LEADS }]);
    expect(rendered[0]).toMatchObject({ leadsCurrent: 7, leadsPrevious: 4 });
  });

  it("names the leads change on the machine-greppable line, and only when the counts moved", async () => {
    const moved = await rerenderReport(
      deps({
        getReport: async () => OLD,
        measureLeads: async () => LEADS,
        storeLeads: async () => true,
      }),
      "recREP",
    );
    expect(moved).toMatchObject({ status: "rendered", leadsChange: "3/1→7/4" });
    expect(formatRerenderResult(moved)).toMatch(/ ga=skipped leads_change=3\/1→7\/4$/);

    const same = await rerenderReport(
      deps({
        getReport: async () => OLD,
        measureLeads: async () => ({ current: 3, previous: 1 }),
        storeLeads: async () => true,
      }),
      "recREP",
    );
    expect(same).toMatchObject({ status: "rendered", leadsChange: null });
    expect(formatRerenderResult(same)).not.toContain("leads_change");
  });

  it("never re-measures an approved report, and keeps what is stored when the read fails", async () => {
    let measured = false;
    const rendered: ReportRow[] = [];
    await rerenderReport(
      deps({
        getReport: async () => report({ ...OLD, approvedToSend: true }),
        measureLeads: async () => {
          measured = true;
          return LEADS;
        },
        storeLeads: async () => true,
      }),
      "recREP",
    );
    expect(measured).toBe(false);
    await rerenderReport(
      deps({
        getReport: async () => OLD,
        measureLeads: async () => null,
        storeLeads: async () => true,
        render: async (_s, rep) => {
          rendered.push(rep);
          return { html: "x" };
        },
      }),
      "recREP",
    );
    expect(rendered[0]).toMatchObject({ leadsCurrent: 3, leadsPrevious: 1 });
  });
});
