import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, type Db } from "../../src/db/client.js";
import { bindRedateDeps } from "../../src/cli/commands/report.js";
import {
  approveReportAsSeen,
  getReportById,
  getReportPreview,
  storeChecklistEvidence,
  storeGaVisits,
  storeLeadCounts,
  storeLighthouseScores,
  storeRenderedHtml,
} from "../../src/db/fleet-state.js";
import { reportVersion } from "../../src/reports/report-version.js";
import {
  atomicRerenderDeps,
  rerenderReport,
  type RerenderDeps,
} from "../../src/reports/send/rerender.js";
import { makeWebsiteRow } from "../_helpers/website-row.js";

/**
 * #1725: a refresh stores its numbers and the body that shows them together, or
 * neither, so a page can never offer an approval of numbers its preview does not show.
 */
const REPORT = "recREP";
const NOW = new Date("2026-05-26T13:00:00.000Z");
let dir: string;
let db: Db;
let midRender: () => Promise<unknown>;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "refresh-atomic-"));
  db = await openDb({ url: `file:${join(dir, "t.db")}` });
  midRender = async () => {};
});
afterEach(async () => {
  await db.destroy();
  rmSync(dir, { recursive: true, force: true });
});

const seed = (over: Record<string, string | number | null> = {}) =>
  db
    .insertInto("reports")
    .values({
      id: REPORT,
      report_id: REPORT,
      site_id: "recS",
      report_type: "Maintenance",
      period: "2026-06",
      completed_on: "2026-05-26",
      due_on: "2026-06-01",
      draft_ready: 1,
      approved_to_send: 0,
      send_override: 0,
      ga_users_current: 10,
      ga_users_previous: 5,
      leads_current: 1,
      leads_previous: 1,
      rendered_html: "<p>10 visits, 1 lead</p>",
      ...over,
    })
    .execute();

const io = async (d: Db): Promise<RerenderDeps> => ({
  getReport: (id) => getReportById(d, id),
  getSite: async () => makeWebsiteRow({ id: "recS", name: "Acme" }),
  loadHeaderPlate: async () => ({ bytes: new Uint8Array([1]), generatedAt: null }),
  render: async (_site, r) => {
    await midRender();
    return { html: `<p>${r.gaUsersCurrent} visits, ${r.leadsCurrent} lead</p>` };
  },
  store: (id, html, header, dueOn) => storeRenderedHtml(d, id, html, header, { dueOn }),
  storeEvidence: (id, checklist, evidence, search) =>
    storeChecklistEvidence(d, id, checklist, evidence, search),
  storeScores: (id, scores) => storeLighthouseScores(d, id, scores),
  measureVisits: async () => ({ value: { current: 412, previous: 300 } }),
  storeVisits: (id, visits) => storeGaVisits(d, id, visits),
  measureLeads: async () => ({ current: 7, previous: 6 }),
  storeLeads: (id, leads) => storeLeadCounts(d, id, leads),
  now: () => NOW,
});

const refresh = async (bind = io) => rerenderReport(await atomicRerenderDeps(db, bind), REPORT);
const held = async () => {
  const row = (await getReportById(db, REPORT))!;
  const html = (await getReportPreview(db, REPORT))!.html;
  return [row.gaUsersCurrent, row.leadsCurrent, html];
};
const OLD = [10, 1, "<p>10 visits, 1 lead</p>"];

describe("a refresh stores its numbers and its body together (#1725)", () => {
  it("stores both when it renders", async () => {
    await seed();
    expect((await refresh()).status).toBe("rendered");
    expect(await held()).toEqual([412, 7, "<p>412 visits, 7 lead</p>"]);
  });

  it("stores neither when the render fails", async () => {
    await seed();
    midRender = async () => {
      throw new Error("sharp failed");
    };
    await expect(refresh()).rejects.toThrow("sharp failed");
    expect(await held()).toEqual(OLD);
  });

  it("stores neither, and says so, when the site has no header plate", async () => {
    await seed();
    const r = await refresh(async (d) => ({ ...(await io(d)), loadHeaderPlate: async () => null }));
    expect(r.status).toBe("no-header");
    expect(await held()).toEqual(OLD);
  });

  it("shows the old numbers while it renders, and leaves an approval of them alone", async () => {
    await seed();
    let approved = false;
    midRender = async () => {
      expect(await held()).toEqual(OLD);
      const seen = reportVersion((await getReportById(db, REPORT))!);
      approved = await approveReportAsSeen(db, REPORT, { approved_to_send: 1 }, seen);
    };
    expect((await refresh()).status).toBe("not-stored");
    expect(approved).toBe(true);
    expect(await held()).toEqual(OLD);
  });

  it("stores neither over a refresh that finished while it rendered", async () => {
    await seed();
    midRender = async () => {
      await storeLeadCounts(db, REPORT, { current: 3, previous: 1 });
      await storeRenderedHtml(db, REPORT, "<p>10 visits, 3 lead</p>");
    };
    const r = await refresh(async (d) => {
      const { measureLeads: _m, storeLeads: _s, ...rest } = await io(d);
      return rest;
    });
    expect(r.status).toBe("not-stored");
    expect(await held()).toEqual([10, 3, "<p>10 visits, 3 lead</p>"]);
  });

  it("puts the numbers back when the body's own write is refused", async () => {
    await seed();
    const r = await refresh(async (d) => ({ ...(await io(d)), store: async () => false }));
    expect(r.status).toBe("not-stored");
    expect(await held()).toEqual(OLD);
  });

  it("refreshes the body of an approved report, whose numbers are locked", async () => {
    await seed({ approved_to_send: 1, rendered_html: "<p>before his note</p>" });
    expect((await refresh()).status).toBe("rendered");
    expect(await held()).toEqual([10, 1, "<p>10 visits, 1 lead</p>"]);
  });

  it("a withdrawn report keeps its numbers, and its body is rendered from them", async () => {
    await seed({ withdrawn_at: "2026-05-20T00:00:00.000Z", rendered_html: "<p>x</p>" });
    expect(await refresh()).toMatchObject({ status: "rendered", ga: "not-written" });
    expect(await held()).toEqual(OLD);
  });
});

describe("the nightly's re-date stores the numbers with the new date (#1725)", () => {
  const move = { from: "2026-06-01", to: "2026-06-02" };
  const mark = { by: "nightly: due date moved 2026-06-01 → 2026-06-02", ours: false };
  const redate = async () =>
    (
      await bindRedateDeps(
        async () => db,
        async (d) => ({
          ...(await io(d)),
          store: async () => {
            throw new Error("the re-date must store through storeRedatedBody");
          },
        }),
      )
    ).rerender(REPORT, move, mark);

  it("stores the numbers, the body and the date", async () => {
    await seed();
    expect(await redate()).toEqual({ status: "rendered", stored: true });
    expect(await held()).toEqual([412, 7, "<p>412 visits, 7 lead</p>"]);
    expect((await getReportById(db, REPORT))!.dueOn).toBe("2026-06-02");
  });

  it("stores none of them when the row was approved while it rendered", async () => {
    await seed();
    midRender = () =>
      db.updateTable("reports").set({ approved_to_send: 1 }).where("id", "=", REPORT).execute();
    expect(await redate()).toEqual({ status: "rendered", stored: false });
    expect(await held()).toEqual(OLD);
    expect((await getReportById(db, REPORT))!.dueOn).toBe("2026-06-01");
  });
});
