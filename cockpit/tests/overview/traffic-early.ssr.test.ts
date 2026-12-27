import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, type Db } from "../../../src/db/client.js";
import { OVERVIEW_NIGHTS, readOverviewNights } from "../../../src/fleet-daily/read.js";
import { overviewFromSnapshot } from "../../src/lib/overview/view.js";
import { night, snapshot, trafficBlock } from "./fixtures.js";

/**
 * #2066: before 6am Pacific the page leaves tonight's row out. These go through the real reader,
 * which keeps each per-day series on only two nights: fixtures built by hand put one on every
 * night, and hid that the tiles and charts read nothing from the nightly's write until 6am.
 */
describe("the traffic tiles and charts when tonight's row is written before 6am Pacific", () => {
  let dir: string;
  let db: Db;
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "traffic-early-"));
    db = await openDb({ url: `file:${join(dir, "db.sqlite")}` });
  });
  afterEach(async () => {
    await db.destroy();
    rmSync(dir, { recursive: true, force: true });
  });

  /** A full reader's worth of nights, the newest Oct 26 written by `newest`. */
  async function nights(newest: (date: string) => unknown) {
    for (let i = 0; i < OVERVIEW_NIGHTS; i++) {
      const date = new Date(Date.UTC(2026, 9, 26 - i)).toISOString().slice(0, 10);
      const { counts } = night(date);
      const traffic = i === 0 ? newest(date) : { value: trafficBlock(date) };
      await db
        .insertInto("fleet_daily")
        .values({
          night: date,
          counts: JSON.stringify({ ...counts, traffic }),
          written_at: `${date}T07:00:00.000Z`,
        })
        .execute();
    }
    return readOverviewNights(db);
  }
  const read = (rows: Awaited<ReturnType<typeof nights>>, at: string) => {
    const v = overviewFromSnapshot(snapshot({ nights: rows }), new Date(at));
    const drawn = (v.trends.charts ?? [])
      .filter((c) => c.series[0]!.points.some((p) => p.partial !== undefined))
      .map((c) => c.series[0]!.points.filter((p) => p.value !== null).length);
    return { visits: v.numbers[0]!.value, search: v.numbers[1]!.value, drawn };
  };

  it("one snapshot reads the night before until 6am, and tonight's from 6am", async () => {
    // One more visit tonight, on its last day, tells the two nights apart.
    const rows = await nights((date) => {
      const b = trafficBlock(date);
      const v = (b.visits as { value: { current: number; daily: Array<{ visits: number }> } })
        .value;
      v.current += 1;
      v.daily[v.daily.length - 1]!.visits += 1;
      return { value: b };
    });
    for (const [at, visits] of [
      ["2026-10-27T12:59:59.999Z", "1,674"],
      ["2026-10-27T13:00:00.000Z", "1,675"],
    ] as const) {
      const r = read(rows, at);
      expect(r.visits).toBe(visits);
      expect(r.search).toBe("12,521");
      expect(r.drawn).toHaveLength(3);
      for (const n of r.drawn) expect(n).toBeGreaterThan(20);
    }
  });

  it("a malformed series tonight shows from 6am, not before, and nothing older stands in (#2104)", async () => {
    const rows = await nights((date) => {
      const b = trafficBlock(date);
      (b.visits as { value: { daily: unknown } }).value.daily = "x";
      return { value: b };
    });
    expect(read(rows, "2026-10-27T12:00:00.000Z").visits).toBe("1,674");
    expect(read(rows, "2026-10-27T13:00:00.000Z").visits).not.toBe("1,674");
    expect(read(rows, "2026-10-27T13:00:00.000Z").search).toBe("12,521");
  });
});
