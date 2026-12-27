/**
 * R19 (the operator, 2026-12-23): a Maintenance report with no blockers sends on its due
 * date with no click. The click stays for a report with a note, an override, a site's
 * first report and a hidden analytics block.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDb, type Db } from "../../src/db/client.js";
import {
  approveUnattended,
  claimReportForSend,
  getReportById,
  listSendableReports,
  takeBackUnattended,
} from "../../src/db/fleet-state.js";
import type { ReportRow } from "../../src/reports/report-fields.js";
import { redatedBy, UNATTENDED_BY } from "../../src/reports/report-row.js";
import {
  approveCleanReports,
  sendsOnItsOwn,
  unattendedHold,
  type UnattendedDeps,
} from "../../src/reports/unattended.js";
import { reportRowsFrom } from "../_helpers/raw-rows.js";
import { makeWebsiteRow } from "../_helpers/website-row.js";

const DUE = "2027-01-07";
const BEFORE = new Date("2027-01-06T16:07:00Z");
const ON_DUE = new Date("2027-01-07T16:07:00Z");

const site = makeWebsiteRow({
  id: "recSITE",
  name: "Acme Co",
  url: "https://acme.example.com",
  status: "maintained",
  pointOfContact: "owner@acme.example.com",
  maintenanceFreq: "Quarterly",
  maintenanceFreqRaw: "Quarterly",
  headerImage: { url: "https://x/img.png", filename: "img.png", type: "image/png" },
  pScore: 90,
  rScore: 100,
  bpScore: 100,
  seoScore: 100,
});

const passing = JSON.stringify(
  Object.fromEntries(
    [
      "Maint: Deploy & Function Health",
      "Maint: CMS Checked",
      "Maint: Domain, DNS & SSL",
      "Maint: Security Updates",
      "Maint: Uptime Checked",
      "Maint: Google Indexed",
    ].map((f) => [f, { result: "pass", checkedAt: "2027-01-06T00:00:00.000Z", note: "" }]),
  ),
);

const base = reportRowsFrom([
  {
    id: "recREP",
    fields: {
      "Report ID": "Acme Co — Maintenance — 2027-01-07",
      Site: ["recSITE"],
      "Report type": "Maintenance",
      "Draft ready": true,
      "Approved to send": false,
      "Lighthouse — Performance": 90,
      "Lighthouse — Accessibility": 100,
      "Lighthouse — Best Practices": 100,
      "Lighthouse — SEO": 100,
      "Checklist auto-evidence": passing,
    },
  },
])[0]!;

const draft = (over: Partial<ReportRow> = {}): ReportRow => ({
  ...base,
  dueOn: DUE,
  gaUsersCurrent: 420,
  gaUsersPrevious: 400,
  ...over,
});
const earlier = draft({
  id: "recOLD",
  approvedToSend: true,
  sentAt: "2026-10-07T16:07:00.000Z",
  dueOn: "2026-10-07",
});

const KEPT: Array<[string, Partial<ReportRow>, string]> = [
  ["a note", { commentary: "We rebuilt the menu." }, "has a note"],
  ["a send override", { sendOverride: true }, "has an override"],
  ["an override the nightly took back", { overrideAt: "2027-01-01T00:00:00Z" }, "has an override"],
  ["a subject override", { subjectOverride: "Hello" }, "has an override"],
  [
    "analytics never read",
    { gaUsersCurrent: null, gaUsersPrevious: null },
    "its analytics block is hidden",
  ],
  [
    "analytics too small to show",
    { gaUsersCurrent: 0, gaUsersPrevious: 0 },
    "its analytics block is hidden",
  ],
  [
    "a due date its cycle moved past",
    { dueOn: "2027-01-06" },
    "its cycle has moved to a later date",
  ],
  ["another type", { reportType: "Testing" }, "a Testing report"],
  ["no due date", { dueOn: null }, "no due date"],
  ["an approval he took back", { unapprovedBy: "op@example.com" }, "approval taken back"],
];

describe("unattendedHold", () => {
  it("lets a clean Maintenance report go", () => {
    expect(unattendedHold(site, draft(), [earlier, draft()], ON_DUE)).toBeNull();
    // Analytics with no reading for the period before still show.
    const r = draft({ gaUsersPrevious: null });
    expect(unattendedHold(site, r, [earlier], ON_DUE)).toBeNull();
  });

  it.each(KEPT)("keeps the click for %s", (_name, over, why) => {
    const r = draft(over);
    expect(unattendedHold(site, r, [earlier, r], ON_DUE)).toBe(why);
  });

  it("keeps the click for a site's first Maintenance report, whatever else it was sent", () => {
    const first = "the site's first report";
    expect(unattendedHold(site, draft(), [draft()], ON_DUE)).toBe(first);
    expect(unattendedHold(site, draft(), [{ ...earlier, reportType: "Testing" }], ON_DUE)).toBe(
      first,
    );
    expect(unattendedHold(site, draft(), [{ ...earlier, siteId: "recOTHER" }], ON_DUE)).toBe(first);
    expect(unattendedHold(site, draft(), [{ ...earlier, sentAt: null }], ON_DUE)).toBe(first);
    const testSend = { ...earlier, approvedBy: "test send via Claude" };
    expect(unattendedHold(site, draft(), [testSend], ON_DUE)).toBe(first);
  });

  it.each([
    { maintenanceFreq: "None" as const },
    { status: "launching" as const },
    { status: null },
  ])("never lets a paused or unmaintained site's report go: %o", (over) => {
    expect(unattendedHold({ ...site, ...over }, draft(), [earlier], ON_DUE)).toBe(
      "the site's Maintenance reports are off",
    );
  });

  it("holds a report whose cycle moved on: a slower frequency, or a Testing report that covers it", () => {
    const moved = "its cycle has moved to a later date";
    const yearly = { ...site, maintenanceFreq: "Yearly" as const };
    expect(unattendedHold(yearly, draft(), [earlier], ON_DUE)).toBe(moved);
    const testing = draft({
      id: "recTEST",
      reportType: "Testing",
      sentAt: "2027-01-06T16:07:00.000Z",
    });
    expect(unattendedHold(site, draft(), [earlier, testing], ON_DUE)).toBe(moved);
  });

  it("holds a report over a week late", () => {
    const at = (day: string) =>
      unattendedHold(site, draft(), [earlier], new Date(`${day}T16:07:00Z`));
    expect(at("2027-01-14")).toBeNull();
    expect(at("2027-01-15")).toBe("over 7 days late");
  });

  it("holds a report the approve gate blocks", () => {
    expect(
      unattendedHold({ ...site, pointOfContact: null }, draft(), [earlier], ON_DUE),
    ).not.toBeNull();
    expect(unattendedHold(site, draft({ autoEvidence: null }), [earlier], ON_DUE)).not.toBeNull();
  });

  it("still lets a report go whose approval the nightly took back for a new date", () => {
    const r = draft({ unapprovedBy: redatedBy("2027-01-05", DUE) });
    expect(unattendedHold(site, r, [earlier], ON_DUE)).toBeNull();
  });
});

describe("sendsOnItsOwn", () => {
  it("names the send day of a clean pending draft, and nothing for one that waits", () => {
    expect(sendsOnItsOwn(site, draft(), [earlier], BEFORE)).toBe("Thu 01-07, 8:07am PT");
    expect(sendsOnItsOwn(site, draft(), [earlier], ON_DUE)).toBe("at the next send");
    expect(sendsOnItsOwn(site, draft({ commentary: "x" }), [earlier], BEFORE)).toBeNull();
    expect(sendsOnItsOwn(site, draft({ approvedToSend: true }), [earlier], BEFORE)).toBeNull();
  });
});

describe("approveCleanReports", () => {
  const run = async (
    rows: ReportRow[],
    now = ON_DUE,
    over: Partial<UnattendedDeps> = {},
    roster = [site],
  ) => {
    const approve = vi.fn(async () => true);
    const refresh = vi.fn(async () => "rendered");
    const takeBack = vi.fn(async () => true);
    const result = await approveCleanReports(
      {
        roster: async () => roster,
        allReports: async () => rows,
        refresh,
        takeBack,
        getReport: async (id) => rows.find((r) => r.id === id) ?? null,
        approve,
        ...over,
      },
      now,
    );
    return { ...result, approve, refresh, takeBack };
  };

  it("approves a clean report on its due date, and one whose day was missed", async () => {
    const r = await run([earlier, draft()]);
    expect(r.approve).toHaveBeenCalledExactlyOnceWith("recREP", DUE, ON_DUE);
    expect(r.failed).toBe(false);
    expect(r.lines[0]).toMatch(/^• clean on its due date/);
    const late = await run([earlier, draft()], new Date("2027-01-09T16:07:00Z"));
    expect(late.approve).toHaveBeenCalledOnce();
  });

  it("does nothing before the due date", async () => {
    const r = await run([earlier, draft()], BEFORE);
    expect(r.approve).not.toHaveBeenCalled();
    expect(r.refresh).not.toHaveBeenCalled();
    expect(r.lines).toEqual([]);
  });

  it.each(KEPT)("does not approve a due report with %s", async (_name, over) => {
    const r = await run([earlier, draft(over)]);
    expect(r.approve).not.toHaveBeenCalled();
    expect(r.failed).toBe(false);
  });

  it("does not approve a first report, or a paused site's", async () => {
    expect((await run([draft()])).approve).not.toHaveBeenCalled();
    const paused = [{ ...site, maintenanceFreq: "None" as const }];
    expect((await run([earlier, draft()], ON_DUE, {}, paused)).approve).not.toHaveBeenCalled();
  });

  it("does not approve a withdrawn, sent or already approved report", async () => {
    const stamp = "2027-01-02T00:00:00Z";
    for (const over of [{ withdrawnAt: stamp }, { sentAt: stamp }, { approvedToSend: true }]) {
      expect((await run([earlier, draft(over)])).approve).not.toHaveBeenCalled();
    }
  });

  it("judges the refreshed row: a check that failed since the draft keeps the click", async () => {
    const r = await run([earlier, draft()], ON_DUE, {
      getReport: async () => draft({ autoEvidence: null }),
    });
    expect(r.approve).not.toHaveBeenCalled();
    expect(r.lines[0]).toMatch(/^• waits for approval/);
  });

  it("a report that cannot be re-rendered waits, and reds the run", async () => {
    const r = await run([earlier, draft()], ON_DUE, { refresh: async () => "no-header" });
    expect(r.approve).not.toHaveBeenCalled();
    expect(r.failed).toBe(true);
    expect(r.lines[0]).toMatch(/^✗ .*no-header/);
  });

  it("decides an approval it gave and could not send again, from scratch", async () => {
    const left = { approvedToSend: true, approvedBy: UNATTENDED_BY };
    const clean = await run([earlier, draft(left)]);
    expect(clean.takeBack).toHaveBeenCalledExactlyOnceWith("recREP");
    const noted = await run([earlier, draft({ ...left, commentary: "wait" })]);
    expect(noted.takeBack).toHaveBeenCalledOnce();
    expect(noted.approve).not.toHaveBeenCalled();
    expect(noted.lines[0]).toContain("has a note");
    // Not one a person gave, nor one whose email may have gone out.
    for (const over of [{ approvedBy: "op@example.com" }, { sendStartedAt: "2027-01-07" }]) {
      expect((await run([earlier, draft({ ...left, ...over })])).takeBack).not.toHaveBeenCalled();
    }
  });

  it("one site's bad schedule, or a failed take-back, never stops another's report", async () => {
    const bad = { ...site, id: "recBAD", maintenanceDay: "01/2027x" };
    const theirs = draft({ id: "recBADREP", siteId: "recBAD" });
    const r = await run([theirs, earlier, draft()], ON_DUE, {}, [bad, site]);
    expect(r.approve).toHaveBeenCalledExactlyOnceWith("recREP", DUE, ON_DUE);
    expect(r.lines.join()).toContain("its schedule could not be read");

    const left = draft({ id: "recLEFT", approvedToSend: true, approvedBy: UNATTENDED_BY });
    const takeBack = async () => {
      throw new Error("store down");
    };
    const t = await run([left, earlier, draft()], ON_DUE, { takeBack });
    expect(t.approve).toHaveBeenCalledExactlyOnceWith("recREP", DUE, ON_DUE);
    expect(t.failed).toBe(true);
    expect(t.lines[0]).toMatch(/^✗ .*store down/);
  });

  it("a report whose site is gone waits", async () => {
    const r = await run([earlier, draft()], ON_DUE, {}, []);
    expect(r.approve).not.toHaveBeenCalled();
    expect(r.lines[0]).toContain("its site is not in the store");
  });

  it("says so when the row changed under it", async () => {
    const r = await run([earlier, draft()], ON_DUE, { approve: async () => false });
    expect(r.lines).toEqual([
      "• waits for approval (it changed while this run worked): Acme Co — Maintenance — 2027-01-07",
    ]);
  });

  it("a report approved while its preview re-rendered waits, and fails nothing", async () => {
    const r = await run([earlier, draft()], ON_DUE, { refresh: async () => "not-stored" });
    expect(r.approve).not.toHaveBeenCalled();
    expect(r.failed).toBe(false);
    expect(r.lines).toEqual([
      "• waits for approval (it changed while this run worked): Acme Co — Maintenance — 2027-01-07",
    ]);
  });

  it("one report's failure is a ✗ line and does not stop the next", async () => {
    const second = draft({ id: "recREP2", reportId: "R2" });
    const r = await run([earlier, draft(), second], ON_DUE, {
      refresh: async (id) => {
        if (id === "recREP") throw new Error("boom");
        return "rendered";
      },
    });
    expect(r.failed).toBe(true);
    expect(r.lines[0]).toMatch(/^✗ .*boom/);
    expect(r.approve).toHaveBeenCalledExactlyOnceWith("recREP2", DUE, ON_DUE);
  });
});

describe("approveUnattended", () => {
  let db: Db;
  beforeEach(async () => {
    db = await openDb({ url: ":memory:" });
  });
  afterEach(async () => {
    await db.destroy();
  });
  const seed = (over: Record<string, unknown> = {}) =>
    db
      .insertInto("reports")
      .values({
        id: "recREP",
        report_id: "R1",
        site_id: "recSITE",
        report_type: "Maintenance",
        draft_ready: 1,
        approved_to_send: 0,
        send_override: 0,
        due_on: DUE,
        ...over,
      })
      .execute();

  it("approves the row under its own name, and the send queue then holds it", async () => {
    await seed();
    expect(await approveUnattended(db, "recREP", DUE, ON_DUE)).toBe(true);
    expect(await getReportById(db, "recREP")).toMatchObject({
      approvedToSend: true,
      approvedAt: ON_DUE.toISOString(),
      approvedBy: UNATTENDED_BY,
    });
    expect((await listSendableReports(db)).map((r) => r.id)).toEqual(["recREP"]);
  });

  it.each([
    [{ commentary: "a note" }],
    [{ send_override: 1 }],
    [{ override_at: "2027-01-01T00:00:00Z" }],
    [{ subject_override: "Hi" }],
    [{ withdrawn_at: "2027-01-01T00:00:00Z" }],
    [{ sent_at: "2027-01-01T00:00:00Z" }],
    [{ due_on: "2027-01-08" }],
    [{ draft_ready: 0 }],
    [{ approved_to_send: 1 }],
    [{ report_type: "Testing" }],
    [{ unapproved_by: "op@example.com" }],
  ])("matches nothing when the row changed to %o", async (over) => {
    await seed(over);
    expect(await approveUnattended(db, "recREP", DUE, ON_DUE)).toBe(false);
  });

  it("a note added after its approval stops the claim, but not a retry of a claimed send", async () => {
    await seed();
    await approveUnattended(db, "recREP", DUE, ON_DUE);
    const note = (commentary: string | null) =>
      db.updateTable("reports").set({ commentary }).where("id", "=", "recREP").execute();
    const claim = () => claimReportForSend(db, "recREP", ON_DUE.toISOString(), ON_DUE);
    await note("wait");
    expect(await claim()).toBe(false);
    await note(null);
    const subject = (subject_override: string | null) =>
      db.updateTable("reports").set({ subject_override }).where("id", "=", "recREP").execute();
    await subject("New subject");
    expect(await claim()).toBe(false);
    await subject(null);
    expect(await claim()).toBe(true);
    await note("wait");
    expect(await claim()).toBe(true);
  });

  it("takes back its own unsent approval only", async () => {
    await seed();
    await approveUnattended(db, "recREP", DUE, ON_DUE);
    expect(await takeBackUnattended(db, "recREP")).toBe(true);
    expect(await getReportById(db, "recREP")).toMatchObject({
      approvedToSend: false,
      approvedAt: null,
      approvedBy: null,
    });
    const put = (over: Record<string, unknown>) =>
      db
        .updateTable("reports")
        .set({ approved_to_send: 1, approved_by: UNATTENDED_BY, ...over })
        .where("id", "=", "recREP")
        .execute();
    await put({ approved_by: "op@example.com" });
    expect(await takeBackUnattended(db, "recREP")).toBe(false);
    await put({ send_started_at: "2027-01-07T16:07:00Z" });
    expect(await takeBackUnattended(db, "recREP")).toBe(false);
    await put({ send_started_at: null, sent_at: "2027-01-07T16:07:00Z" });
    expect(await takeBackUnattended(db, "recREP")).toBe(false);
  });

  it("matches a row the nightly took back, or one with a blank note", async () => {
    await seed({ unapproved_by: redatedBy("2027-01-05", DUE), commentary: "  " });
    expect(await approveUnattended(db, "recREP", DUE, ON_DUE)).toBe(true);
  });
});
