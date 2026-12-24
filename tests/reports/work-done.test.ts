/** R22: the work-done block in a Maintenance report, from the fleet's recorded events. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import sharp from "sharp";
import { openDb, type Db } from "../../src/db/client.js";
import { recordFleetEvent, type FleetEventType } from "../../src/db/fleet-events.js";
import {
  getReportById,
  getSiteBySlug,
  mirrorHealthFields,
  mirrorSiteInsert,
} from "../../src/db/fleet-state.js";
import { draftReportForSite } from "../../src/reports/draft.js";
import { renderReportHtml } from "../../src/reports/render.js";
import { makeReportMirror } from "../../src/reports/report-mirror.js";
import { renderReportFromRow } from "../../src/reports/send/render-from-row.js";
import type { ReportData } from "../../src/reports/types.js";
import {
  countWorkDone,
  parseWorkDone,
  workDoneRows,
  type WorkDone,
} from "../../src/reports/work-done.js";

const period = { start: "2026-10-08", end: "2026-12-31" };
const ev = (type: FleetEventType, ts: string, summary = "") => ({
  type,
  ts,
  summary,
});
const none: WorkDone = {
  from: "2026-10-08",
  to: "2026-12-31",
  updates: 0,
  securityUpdates: 0,
  certRenewed: false,
};

describe("countWorkDone", () => {
  it("counts live updates, security ones apart, and a renewed certificate, but not a cleared alert", () => {
    const events = [
      ev("pr_automerged", "2026-12-07T04:56:16Z", "auto-merged all non-major dependencies (main)"),
      ev("pr_automerged", "2026-12-23T18:21:18Z", "auto-merged pnpm→12.10.0 [security] (main)"),
      ev("pr_automerged", "2026-12-23T18:21:50Z", "auto-merged pnpm→12.10.0 [security] (staging)"),
      ev("pr_automerged", "2026-12-22T04:54:59Z", "auto-merged lock file maintenance"),
      ev("vuln_cleared", "2026-12-10T06:16:15.945Z", "cleared 3"),
      ev("vuln_cleared", "2026-12-24T06:17:45.000Z", "cleared 1"),
      ev("cert_renewed", "2026-12-10T06:45:51.516Z", "renewed"),
      ev("site_deployed", "2026-12-11T06:45:51.516Z"),
    ];
    expect(countWorkDone(events, period, "2026-09-01T00:00:00Z")).toEqual({
      ...none,
      updates: 2,
      securityUpdates: 1,
      certRenewed: true,
    });
  });

  it("leaves out work from outside the period, and keeps its first and last day", () => {
    const at = (ts: string) =>
      countWorkDone([ev("pr_automerged", ts, "x (main)")], period, null).updates;
    expect(at("2026-10-07T23:59:59Z")).toBe(0);
    expect(at("2026-10-08T00:00:00Z")).toBe(1);
    expect(at("2026-12-31T23:59:59Z")).toBe(1);
    expect(at("2027-01-01T00:00:00Z")).toBe(0);
  });

  it("starts its dates where the record starts, when that is inside the period", () => {
    expect(countWorkDone([], period, "2026-11-24T07:40:31Z").from).toBe("2026-11-24");
    expect(countWorkDone([], period, "2026-09-01T00:00:00Z").from).toBe("2026-10-08");
  });
});

describe("workDoneRows", () => {
  it("lists only what happened, in the singular for one", () => {
    expect(workDoneRows(none)).toEqual([]);
    expect(workDoneRows({ ...none, updates: 1, securityUpdates: 1 })).toEqual([
      "1 round of software updates",
      "1 security update",
    ]);
    expect(workDoneRows({ ...none, updates: 4, securityUpdates: 3, certRenewed: true })).toEqual([
      "4 rounds of software updates",
      "3 security updates",
      "Security certificate renewed",
    ]);
  });
});

describe("parseWorkDone", () => {
  it("round-trips a stored count, and is null for anything else", () => {
    expect(parseWorkDone(JSON.stringify(none))).toEqual(none);
    for (const bad of [
      null,
      "",
      "null",
      "{}",
      "[1]",
      '{"from":"2026-10-08"}',
      JSON.stringify({ ...none, to: "y" }),
    ]) {
      expect(parseWorkDone(bad)).toBeNull();
    }
  });
});

describe("the block in the email", () => {
  const html = async (over: Partial<ReportData>) =>
    (
      await renderReportHtml({
        siteName: "Acme",
        siteUrl: "https://acme.example.com",
        reportType: "Maintenance",
        completedOn: new Date("2027-01-07"),
        lighthouse: { performance: 90, accessibility: 100, bestPractices: 100, seo: 100 },
        lastTestedDate: null,
        commentary: null,
        headerImageCid: "acme-header",
        ...over,
      })
    ).html;

  it("renders its rows and dates between the checks and the scores", async () => {
    const out = await html({ workDone: { ...none, updates: 4, securityUpdates: 3 } });
    expect(out).toContain(">WORK DONE<");
    expect(out).toContain("What we did on your site from 10.08.2026 to 12.31.2026.");
    expect(out).toContain("4 rounds of software updates");
    expect(out).toContain("3 security updates");
    expect(out).not.toContain("Security certificate renewed");
    expect(out.indexOf(">WORK DONE<")).toBeGreaterThan(out.indexOf(">MAINTENANCE CHECKS<"));
    expect(out.indexOf(">WORK DONE<")).toBeLessThan(out.indexOf(">LIGHTHOUSE SCORES*<"));
  });

  it("renders nothing, heading included, when there is nothing to list", async () => {
    for (const workDone of [none, null, undefined]) {
      const out = await html({ workDone });
      expect(out).not.toContain("WORK DONE");
      expect(out).not.toContain("What we did on your site");
    }
  });
});

describe("drafting a Maintenance report", () => {
  let db: Db;
  beforeEach(async () => {
    vi.stubEnv("GA_SUBJECT", "");
    db = await openDb({ url: ":memory:" });
    await mirrorSiteInsert(
      db,
      {
        id: "recSITE",
        fields: {
          Name: "Acme",
          Status: "maintained",
          url: "https://acme.example.com",
          "maintenence freq": "Quarterly",
        },
      },
      "2026-05-01T00:00:00.000Z",
    );
    await mirrorHealthFields(db, "recSITE", {
      pScore: 90,
      rScore: 100,
      bpScore: 100,
      seoScore: 100,
    });
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await db.destroy();
  });

  const draft = async () => {
    const site = (await getSiteBySlug(db, "acme"))!;
    const reportMirror = await makeReportMirror(async () => db);
    return draftReportForSite(site, "Maintenance", { refreshHeader: false, reportMirror });
  };
  const merged = (n: number, siteId: string, daysAgo: number) =>
    recordFleetEvent(db, {
      id: `pr_automerged:${siteId}#${n}`,
      ts: new Date(Date.now() - daysAgo * 86_400_000).toISOString(),
      type: "pr_automerged",
      siteId,
      siteName: null,
      summary: "auto-merged x (main)",
      data: null,
    });

  it("counts this site's own events in the period and stores them apart from the note", async () => {
    await merged(1, "recSITE", 2);
    await merged(2, "recSITE", 5);
    await merged(3, "recOTHER", 2);
    await merged(4, "recSITE", 60); // before a first report's 30-day period
    const result = await draft();
    expect(result.html).toContain("2 rounds of software updates");
    const row = await getReportById(db, result.reportRow!.id);
    expect(row).toMatchObject({ workDone: { updates: 2 }, commentary: null });

    // The email the client gets is rendered from the stored row.
    const site = (await getSiteBySlug(db, "acme"))!;
    const plate = await sharp({ create: { width: 8, height: 8, channels: 3, background: "red" } })
      .png()
      .toBuffer();
    const sent = await renderReportFromRow(site, row!, plate);
    expect(sent.html).toContain(">WORK DONE<");
    expect(sent.html).toContain("2 rounds of software updates");
  });

  it("leaves the draft day's own work to the next report", async () => {
    await merged(1, "recSITE", 0);
    await merged(2, "recSITE", 1);
    const row = (await draft()).reportRow!;
    const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    expect(row.workDone).toMatchObject({ updates: 1, to: yesterday });
  });

  it("drafts without the block when the events cannot be read", async () => {
    await db.schema.dropTable("fleet_events").execute();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const result = await draft();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("work-done count failed for Acme"));
    expect(result.html).not.toContain("WORK DONE");
    expect(result.reportRow!.workDone).toBeNull();
  });
});
