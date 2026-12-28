import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, type Db } from "../../src/db/client.js";
import { approveReportAsSeen, getReportById } from "../../src/db/fleet-state.js";
import { reportVersion } from "../../src/reports/report-version.js";

/**
 * #1725, #2225: an approval lands only on the row the operator saw. One change to
 * each column his report's email shows, made before the write reads the row and
 * again between that read and its UPDATE. Real libSQL, one temp file per test.
 */
const CHANGES: Record<string, string | number | null> = {
  due_on: "2026-10-01",
  completed_on: "2026-09-09",
  lighthouse_performance: 61,
  lighthouse_accessibility: 62,
  lighthouse_best_practices: 63,
  lighthouse_seo: null,
  ga_users_current: 7,
  ga_users_previous: 8,
  leads_current: 9,
  leads_previous: null,
  work_done: JSON.stringify({
    from: "2026-09-01",
    to: "2026-09-30",
    updates: 3,
    securityUpdates: 1,
  }),
  search_found_page1: 1,
  search_position: 3,
  last_tested_date: "2026-09-10",
  checklist_auto_evidence: JSON.stringify({
    "SSL check": { result: "fail", checkedAt: "2026-09-02T00:00:00.000Z", note: "n" },
  }),
};

let dir: string;
let db: Db;
let seen: string;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "approve-as-seen-"));
  db = await openDb({ url: `file:${join(dir, "x.sqlite")}` });
  await db
    .insertInto("sites")
    .values({ id: "s", slug: "s", name: "S", url: "https://example.com" } as never)
    .execute();
  await db
    .insertInto("reports")
    .values({
      id: "r",
      site_id: "s",
      report_id: "s-2026-09",
      report_type: "Maintenance",
      draft_ready: 1,
      due_on: "2026-09-01",
      lighthouse_performance: 98,
      lighthouse_accessibility: 100,
      lighthouse_best_practices: 96,
      lighthouse_seo: 100,
      leads_previous: 2,
    } as never)
    .execute();
  seen = reportVersion((await getReportById(db, "r"))!);
});
afterEach(async () => {
  await db.destroy();
  rmSync(dir, { recursive: true, force: true });
});

const change = (column: string) =>
  db
    .updateTable("reports")
    .set({ [column]: CHANGES[column] })
    .where("id", "=", "r")
    .execute();
const approved = async () => (await getReportById(db, "r"))!.approvedToSend;

/** `db`, with `run` landing right after its first query's result. */
function after(run: () => Promise<unknown>): Db {
  let ran = false;
  return db.withPlugin({
    transformQuery: ({ node }) => node,
    transformResult: async ({ result }) => {
      if (!ran) {
        ran = true;
        await run();
      }
      return result;
    },
  });
}

describe("approveReportAsSeen", () => {
  it("control: lands on an unchanged row, even with a write in between", async () => {
    const mid = after(() =>
      db.updateTable("reports").set({ commentary: "hi" }).where("id", "=", "r").execute(),
    );
    expect(await approveReportAsSeen(mid, "r", { approved_to_send: 1 }, seen)).toBe(true);
    expect(await approved()).toBe(true);
  });

  it("false for a row that is not there", async () => {
    expect(await approveReportAsSeen(db, "nope", { approved_to_send: 1 }, seen)).toBe(false);
  });

  it.each(Object.keys(CHANGES))("refuses a row whose %s changed before it", async (column) => {
    await change(column);
    expect(await approveReportAsSeen(db, "r", { approved_to_send: 1 }, seen)).toBe(false);
    expect(await approved()).toBe(false);
  });

  it.each(Object.keys(CHANGES))("refuses one whose %s changes mid-write", async (column) => {
    const mid = after(() => change(column));
    expect(await approveReportAsSeen(mid, "r", { approved_to_send: 1 }, seen)).toBe(false);
    expect(await approved()).toBe(false);
  });
});
