/**
 * #2157: the nightly's re-date stores the re-rendered body and the cycle's new
 * due date in one write, and only on a row that is still draft-ready,
 * unapproved, unsent, unwithdrawn and unclaimed, so an approval given while the
 * body rendered keeps the date and body it was given for. Over a temp libSQL
 * database.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, type Db } from "../../src/db/client.js";
import {
  getReportById,
  mirrorSiteInsert,
  storeRedatedBody,
  getReportPreview,
  remarkRedatedReport,
  unapproveReportIfUnsent,
} from "../../src/db/fleet-state.js";
import { redatedBy, redatedMove } from "../../src/reports/report-row.js";
import { bindRedateDeps } from "../../src/cli/commands/report.js";
import { makeWebsiteRow } from "../_helpers/website-row.js";

const SITE = "recREDATESITE";
const REPORT = "recREDATEREPORT";
/** A row's move from the date `seed` gives it. */
const to = (day: string) => ({ from: "2026-06-01", to: day });
const ANY = { by: redatedBy("2026-06-01", "2026-06-02"), ours: false };
let dir: string;
let db: Db;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "redate-"));
  db = await openDb({ url: `file:${join(dir, "fleet.db")}` });
  await mirrorSiteInsert(
    db,
    { id: SITE, fields: { Name: "Redate Co", Status: "maintained", url: "https://r.example.com" } },
    "2026-05-01T00:00:00.000Z",
  );
});

afterEach(async () => {
  await db.destroy();
  rmSync(dir, { recursive: true, force: true });
});

async function seed(over: Record<string, unknown> = {}) {
  await db
    .insertInto("reports")
    .values({
      id: REPORT,
      report_id: "Redate Co — Maintenance — 2026-05-26",
      site_id: SITE,
      report_type: "Maintenance",
      period: "2026-06",
      completed_on: "2026-05-26",
      draft_ready: 1,
      approved_to_send: 0,
      send_override: 0,
      sent_at: null,
      due_on: "2026-06-01",
      rendered_html: "<p>06-01</p>",
      ...over,
    })
    .execute();
}

const stored = async () => {
  const r = await db
    .selectFrom("reports")
    .select(["due_on", "rendered_html"])
    .where("id", "=", REPORT)
    .executeTakeFirstOrThrow();
  return { dueOn: r.due_on, html: r.rendered_html };
};

describe("storeRedatedBody", () => {
  it("stores the body and the date together on a ready, unapproved, unsent, unwithdrawn, unclaimed row", async () => {
    await seed();
    expect(await storeRedatedBody(db, REPORT, to("2026-06-02"), "<p>06-02</p>", ANY)).toBe(true);
    expect(await stored()).toEqual({ dueOn: "2026-06-02", html: "<p>06-02</p>" });
  });

  it.each([
    ["approved", { approved_to_send: 1 }],
    ["sent", { sent_at: "2026-05-26T16:07:00.000Z" }],
    ["withdrawn", { withdrawn_at: "2026-05-26T10:00:00.000Z" }],
    ["claimed for a send", { send_started_at: "2026-05-26T16:07:01.000Z" }],
    ["superseded (not draft-ready)", { draft_ready: 0 }],
  ])("leaves a row that is %s on its date and body", async (_name, over) => {
    await seed(over);
    expect(await storeRedatedBody(db, REPORT, to("2026-06-02"), "<p>06-02</p>", ANY)).toBe(false);
    expect(await stored()).toEqual({ dueOn: "2026-06-01", html: "<p>06-01</p>" });
  });
});

describe("storeRedatedBody's preview header (2026-12-16)", () => {
  const header = async () => {
    const r = await db
      .selectFrom("reports")
      .select("preview_header")
      .where("id", "=", REPORT)
      .executeTakeFirstOrThrow();
    return r.preview_header === null ? null : [...new Uint8Array(r.preview_header)];
  };

  it("replaces the header with the body when the write matches", async () => {
    await seed({ preview_header: new Uint8Array([1, 1]) });
    const NEW = { bytes: new Uint8Array([2, 2, 2]), plateAt: null };
    expect(await storeRedatedBody(db, REPORT, to("2026-06-02"), "<p>06-02</p>", ANY, NEW)).toBe(
      true,
    );
    expect(await header()).toEqual([2, 2, 2]);
  });

  it("leaves the header as it was when the write is refused", async () => {
    await seed({ preview_header: new Uint8Array([1, 1]), approved_to_send: 1 });
    expect(
      await storeRedatedBody(db, REPORT, to("2026-06-02"), "<p>06-02</p>", ANY, {
        bytes: new Uint8Array([2]),
        plateAt: null,
      }),
    ).toBe(false);
    expect(await header()).toEqual([1, 1]);
  });
});

describe("storeRedatedBody's move", () => {
  const read = async () => (await getReportById(db, REPORT))!;
  const A = redatedBy("2026-06-01", "2026-06-02");

  it("the period follows the new date, and an anchor edit's new month with it (#2221)", async () => {
    await seed({ unapproved_by: redatedBy("2026-06-01", "2026-07-05") });
    const mark = { by: redatedBy("2026-06-01", "2026-07-05"), ours: true };
    expect(await storeRedatedBody(db, REPORT, to("2026-07-05"), "<p>07-05</p>", mark)).toBe(true);
    expect([(await read()).dueOn, (await read()).period]).toEqual(["2026-07-05", "2026-07"]);
  });

  it("refuses a row another run already moved (#2229)", async () => {
    await seed({ due_on: "2026-06-03" });
    expect(await storeRedatedBody(db, REPORT, to("2026-06-02"), "<p>06-02</p>", ANY)).toBe(false);
    expect((await stored()).dueOn).toBe("2026-06-03");
  });

  it("a mark this run wrote must still be there: he approved and unapproved it meanwhile", async () => {
    await seed({ unapproved_by: "Reddoor" });
    const mark = { by: A, ours: true };
    expect(await storeRedatedBody(db, REPORT, to("2026-06-02"), "<p>06-02</p>", mark)).toBe(false);
    expect((await read()).unapprovedBy).toBe("Reddoor");
    expect(await stored()).toEqual({ dueOn: "2026-06-01", html: "<p>06-01</p>" });
  });
});

describe("remarkRedatedReport (#2226)", () => {
  const WAS = redatedBy("2026-05-30", "2026-06-01");
  const NOW = redatedBy("2026-06-01", "2026-06-02");
  const remark = () => remarkRedatedReport(db, REPORT, "2026-06-01", WAS, NOW);
  const back = "2026-05-26T13:00:00.000Z";

  it("names the new move and keeps when the approval came back", async () => {
    await seed({ unapproved_by: WAS, unapproved_at: back });
    expect(await remark()).toBe(true);
    const row = await getReportById(db, REPORT);
    expect([row?.unapprovedBy, row?.unapprovedAt]).toEqual([NOW, back]);
  });

  it.each([
    ["his own mark", { unapproved_by: "Reddoor" }],
    ["a row moved meanwhile", { due_on: "2026-06-03" }],
    ["an approved row", { approved_to_send: 1 }],
    ["a sent row", { sent_at: "2026-05-26T16:07:00.000Z" }],
    ["a withdrawn row", { withdrawn_at: "2026-05-26T10:00:00.000Z" }],
  ])("leaves %s alone", async (_name, over) => {
    await seed({ unapproved_by: WAS, ...over });
    const before = (await getReportById(db, REPORT))!.unapprovedBy;
    expect(await remark()).toBe(false);
    expect((await getReportById(db, REPORT))!.unapprovedBy).toBe(before);
  });
});

describe("storeRedatedBody after a take-back that missed (another run's, or his own)", () => {
  const A = "nightly: due date moved 2026-06-01 → 2026-06-02";
  const B = "nightly: due date moved 2026-06-01 → 2026-06-03";
  const mark = async () =>
    (
      await db
        .selectFrom("reports")
        .select("unapproved_by")
        .where("id", "=", REPORT)
        .executeTakeFirstOrThrow()
    ).unapproved_by;

  it("refuses where another run's nightly mark names another move: that run owns the move", async () => {
    await seed({ unapproved_by: A });
    expect(
      await storeRedatedBody(db, REPORT, to("2026-06-03"), "<p>06-03</p>", { by: B, ours: false }),
    ).toBe(false);
    expect(await mark()).toBe(A);
    expect(await stored()).toEqual({ dueOn: "2026-06-01", html: "<p>06-01</p>" });
  });

  it("stores where the mark already names this move (another run took it back for the same one)", async () => {
    await seed({ unapproved_by: B });
    expect(
      await storeRedatedBody(db, REPORT, to("2026-06-03"), "<p>06-03</p>", { by: B, ours: false }),
    ).toBe(true);
    expect(await mark()).toBe(B);
    expect(await stored()).toEqual({ dueOn: "2026-06-03", html: "<p>06-03</p>" });
  });

  it("keeps the operator's own mark, and still stores", async () => {
    await seed({ unapproved_by: "dashboard" });
    expect(
      await storeRedatedBody(db, REPORT, to("2026-06-03"), "<p>06-03</p>", { by: B, ours: false }),
    ).toBe(true);
    expect(await mark()).toBe("dashboard");
    expect(await stored()).toEqual({ dueOn: "2026-06-03", html: "<p>06-03</p>" });
  });

  it("a row nobody approved takes the move's mark, and no take-back time (#2225)", async () => {
    // SQL's `NULL NOT LIKE …` is not true, so the null case needs its own term.
    await seed({ unapproved_by: null });
    expect(
      await storeRedatedBody(db, REPORT, to("2026-06-03"), "<p>06-03</p>", { by: B, ours: false }),
    ).toBe(true);
    expect(await mark()).toBe(B);
    expect((await getReportById(db, REPORT))?.unapprovedAt).toBeNull();
    expect(await stored()).toEqual({ dueOn: "2026-06-03", html: "<p>06-03</p>" });
  });

  it.each([
    ["the stale run stores last", ["fresh", "stale"]],
    ["the stale run stores first", ["stale", "fresh"]],
  ])(
    "two overlapping runs: the one whose take-back landed owns the move, whichever stores last (%s)",
    async (_name, order) => {
      await seed({ approved_to_send: 1, approved_at: "2026-05-25T18:00:00.000Z" });
      const at = new Date("2026-05-26T13:00:00.000Z");
      // The fresh run (planned from the edited anchor) takes it back first; the
      // stale run's take-back misses.
      expect(await unapproveReportIfUnsent(db, REPORT, at, B)).toBe(true);
      expect(await unapproveReportIfUnsent(db, REPORT, at, A)).toBe(false);
      const results: Record<string, boolean> = {};
      for (const who of order) {
        results[who] =
          who === "fresh"
            ? await storeRedatedBody(db, REPORT, to("2026-06-03"), "<p>06-03</p>", {
                by: B,
                ours: true,
              })
            : await storeRedatedBody(db, REPORT, to("2026-06-02"), "<p>06-02</p>", {
                by: A,
                ours: false,
              });
      }
      expect(results).toEqual({ fresh: true, stale: false });
      const row = await getReportById(db, REPORT);
      expect(row?.dueOn).toBe("2026-06-03");
      expect(row && redatedMove(row)).toEqual({ from: "2026-06-01", to: "2026-06-03" });
    },
  );
});

describe("bindRedateDeps: the nightly's re-date wiring over Turso", () => {
  const site = makeWebsiteRow({ id: SITE, name: "Redate Co" });
  const AT = new Date("2026-05-26T13:00:00.000Z");
  const by = redatedBy("2026-06-01", "2026-06-02");
  let approveMidRender = false;
  const bind = () =>
    bindRedateDeps(
      async () => db,
      async (d) => ({
        getReport: (id) => getReportById(d, id),
        getSite: async () => site,
        loadHeaderPlate: async () => ({ bytes: new Uint8Array([1]), generatedAt: null }),
        render: async (_s, r) => {
          if (approveMidRender) {
            await d
              .updateTable("reports")
              .set({ approved_to_send: 1 })
              .where("id", "=", REPORT)
              .execute();
          }
          return { html: `<p>${r.dueOn}</p>`, previewHeader: new Uint8Array([0xff, 0xd8, 7]) };
        },
        store: async () => {
          throw new Error("the re-date must store through storeRedatedBody");
        },
        storeEvidence: async () => true,
        storeScores: async () => true,
        now: () => AT,
      }),
    );

  beforeEach(() => {
    approveMidRender = false;
  });

  it("stores the rendered header with the re-dated body (2026-12-16)", async () => {
    await seed();
    const redate = await bind();
    expect((await redate.rerender(REPORT, to("2026-06-02"), ANY)).stored).toBe(true);
    const preview = await getReportPreview(db, REPORT);
    expect(preview?.html).toBe("<p>2026-06-02</p>");
    expect([...(preview?.previewHeader ?? [])]).toEqual([0xff, 0xd8, 7]);
  });

  it("takes the approval back with the move's mark, then stores the body and date", async () => {
    await seed({ approved_to_send: 1, approved_at: "2026-05-25T18:00:00.000Z" });
    const redate = await bind();
    expect(await redate.unapprove(REPORT, AT, by, "2026-06-01")).toBe(true);
    const row = await getReportById(db, REPORT);
    expect(row?.unapprovedBy).toBe(by);
    expect(row?.unapprovedAt).toBe(AT.toISOString());
    expect(await redate.rerender(REPORT, to("2026-06-02"), { by, ours: true })).toEqual({
      status: "rendered",
      stored: true,
    });
    expect(await stored()).toEqual({ dueOn: "2026-06-02", html: "<p>2026-06-02</p>" });
  });

  it("a second move rewrites the first's mark, then stores under it", async () => {
    await seed({ unapproved_by: by, due_on: "2026-06-02", rendered_html: "<p>06-02</p>" });
    const next = redatedBy("2026-06-02", "2026-06-03");
    const redate = await bind();
    expect(await redate.remark(REPORT, "2026-06-02", by, next)).toBe(true);
    const move = { from: "2026-06-02", to: "2026-06-03" };
    expect((await redate.rerender(REPORT, move, { by: next, ours: true })).stored).toBe(true);
    expect((await getReportById(db, REPORT))?.unapprovedBy).toBe(next);
  });

  it("the take-back misses a row that is no longer on the date the move began from (#2229)", async () => {
    await seed({ approved_to_send: 1, due_on: "2026-06-03" });
    const redate = await bind();
    expect(await redate.unapprove(REPORT, AT, by, "2026-06-01")).toBe(false);
    expect((await getReportById(db, REPORT))?.approvedToSend).toBe(true);
  });

  it("says stored: false when an approval lands while the body renders", async () => {
    await seed();
    approveMidRender = true;
    const redate = await bind();
    expect(await redate.rerender(REPORT, to("2026-06-02"), ANY)).toEqual({
      status: "rendered",
      stored: false,
    });
    expect(await stored()).toEqual({ dueOn: "2026-06-01", html: "<p>06-01</p>" });
  });
});

describe("the nightly's take-back, read back from Turso", () => {
  it("records the move in unapproved_by, and the read gives it back", async () => {
    await seed({ approved_to_send: 1, approved_at: "2026-05-25T18:00:00.000Z" });
    expect(
      await unapproveReportIfUnsent(
        db,
        REPORT,
        new Date("2026-05-26T13:00:00.000Z"),
        redatedBy("2026-06-01", "2026-06-02"),
      ),
    ).toBe(true);
    const row = await getReportById(db, REPORT);
    expect(row?.approvedToSend).toBe(false);
    expect(row && redatedMove(row)).toEqual({ from: "2026-06-01", to: "2026-06-02" });
    expect(row?.unapprovedAt).toBe("2026-05-26T13:00:00.000Z");
  });
});
