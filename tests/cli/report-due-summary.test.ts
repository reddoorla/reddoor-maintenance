import { describe, it, expect, vi, beforeEach } from "vitest";

// runDueDraft wires together Turso reads + per-site drafting. Mock the whole
// data layer so we can drive the *summary* behavior: a fleet-wide GA/Search
// outage must be visible in the batch summary, not buried in per-site warnings.
// #612: the composition roots build real mirror factories, which under the
// freeze constant REFUSE to build without libSQL creds. Mocked here so this
// suite asserts what it claims to (the summary behaviour) rather than tracking
// which side of the freeze the constant currently points at — the flip must be
// a one-line change, not a change plus eleven test files.
vi.mock("../../src/audits/health-mirror.js", () => ({
  makeHealthMirror: async () => null,
  makeScheduleMirror: async () => null,
}));
vi.mock("../../src/db/site-mirror.js", () => ({
  makeSiteMirror: async () => ({
    health: async () => {},
    site: async () => {},
  }),
}));
vi.mock("../../src/reports/report-mirror.js", () => ({
  makeReportMirror: async () => ({
    create: async (rec: { id: string }) => ({ id: rec.id }),
    forSite: async () => [],
    body: async () => {},
    patch: async () => {},
  }),
}));
// #646 step 4: the batch's roster and report list are TURSO reads, opened over
// one connection by this very composition root. Mocked at the db boundary, so
// this suite keeps proving the wiring reaches the store the nightly run actually
// uses, without opening one.
vi.mock("../../src/db/client.js", () => ({
  readDbConfig: () => ({ url: "file::memory:" }),
  openDb: async () => ({ destroy: async () => {} }),
}));
vi.mock("../../src/db/fleet-state.js", () => ({
  listSites: async () => [
    { id: "recA", name: "Site A" },
    { id: "recB", name: "Site B" },
  ],
  listAllReports: async () => [],
  // #2157: bound into the re-date deps; this suite has no ready row to re-date.
  unapproveReportIfUnsent: async () => false,
  storeRedatedBody: async () => false,
  remarkRedatedReport: async () => false,
}));
vi.mock("../../src/fleet/site-fields.js", () => ({
  siteSlug: (n: string) => n,
}));
vi.mock("../../src/reports/due.js", () => ({
  findDueReports: () => [
    {
      site: { id: "recA", name: "Site A" },
      reportType: "Maintenance",
      dueDate: new Date("2026-06-09T12:00:00Z"),
    },
    {
      site: { id: "recB", name: "Site B" },
      reportType: "Maintenance",
      dueDate: new Date("2026-06-09T12:00:00Z"),
    },
  ],
  reportPeriodKey: () => "2026-06",
  // #2157's re-date pass: this suite has no ready row, so nothing is held.
  cycleBase: () => null,
  heldUntilDue: () => false,
  nextDueDate: () => null,
}));
vi.mock("../../src/reports/draft.js", () => ({ draftReportForSite: vi.fn() }));

import { runReportCommand } from "../../src/cli/commands/report.js";
import { draftReportForSite } from "../../src/reports/draft.js";

const draftMock = vi.mocked(draftReportForSite);

function draftResult(
  reportId: string,
  softFailures: Array<"ga" | "search"> = [],
  searchDefaultMissed = false,
  searchPropertyMissing = false,
) {
  return {
    reportRow: { reportId } as never,
    htmlPath: null,
    html: "",
    softFailures,
    searchDefaultMissed,
    searchPropertyMissing,
    queued: true,
    supersededIds: [],
  };
}

beforeEach(() => {
  draftMock.mockReset();
});

describe("report --due summary", () => {
  it("appends a soft-failure summary line counting sites whose GA/Search enrichment errored", async () => {
    draftMock
      .mockResolvedValueOnce(draftResult("A — Maintenance — 2026-06-09", ["ga", "search"]))
      .mockResolvedValueOnce(draftResult("B — Maintenance — 2026-06-09", ["ga"]));

    const { output, code } = await runReportCommand(undefined, { due: true });

    // Both sites still drafted (soft-fail is non-fatal) → exit 0.
    expect(output).toMatch(/✓ drafted: A/);
    expect(output).toMatch(/✓ drafted: B/);
    expect(code).toBe(0);
    // One trailing warning, counting SITES not failures (A had 2, still one site).
    expect(output).toMatch(/⚠ 2 sites had GA\/Search/);
  });

  it("omits the summary line when no site soft-failed", async () => {
    draftMock
      .mockResolvedValueOnce(draftResult("A — Maintenance — 2026-06-09", []))
      .mockResolvedValueOnce(draftResult("B — Maintenance — 2026-06-09", []));

    const { output, code } = await runReportCommand(undefined, { due: true });

    expect(code).toBe(0);
    expect(output).not.toContain("⚠");
  });

  it("appends a name-default Search-miss line counting sites whose site-name query found no data", async () => {
    draftMock
      .mockResolvedValueOnce(draftResult("A — Maintenance — 2026-06-09", [], true))
      .mockResolvedValueOnce(draftResult("B — Maintenance — 2026-06-09", [], false));

    const { output, code } = await runReportCommand(undefined, { due: true });

    // Name-default miss is non-fatal (the draft still ships) → exit 0.
    expect(code).toBe(0);
    // Counts SITES, singular here (only A missed).
    expect(output).toMatch(/⚑ 1 site returned no Search Console data for their name/);
  });

  it("omits the name-default Search-miss line when no site missed", async () => {
    draftMock
      .mockResolvedValueOnce(draftResult("A — Maintenance — 2026-06-09", [], false))
      .mockResolvedValueOnce(draftResult("B — Maintenance — 2026-06-09", [], false));

    const { output } = await runReportCommand(undefined, { due: true });

    expect(output).not.toContain("⚑");
  });

  it("surfaces a DISTINCT no-property line (not the query-remedy line) for a searchPropertyMissing site", async () => {
    draftMock
      .mockResolvedValueOnce(draftResult("A — Maintenance — 2026-06-09", [], false, true))
      .mockResolvedValueOnce(draftResult("B — Maintenance — 2026-06-09", [], false, false));

    const { output, code } = await runReportCommand(undefined, { due: true });

    expect(code).toBe(0);
    expect(output).toMatch(/⚑ 1 site matched NO Search Console property/);
    // The wrong remedy must NOT appear — a query change can't fix a missing property.
    expect(output).not.toMatch(/no Search Console data for their name/);
  });
});
