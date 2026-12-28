import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, type Db } from "../../src/db/client.js";
import { OVERVIEW_NIGHTS, readLeads, readOverviewNights } from "../../src/fleet-daily/read.js";
import { readTraffic } from "../../src/fleet-daily/traffic.js";

/**
 * P1-78g review round 1 (C6, C7): the overview's nights are read on `/`, which is
 * the sign-in landing, so a row missing a block (written before it existed, or by
 * hand) reads that block as unmeasured instead of throwing the page.
 */
describe("readOverviewNights guards every block it reads", () => {
  let dir: string;
  let db: Db;
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "overview-nights-"));
    db = await openDb({ url: `file:${join(dir, "db.sqlite")}` });
  });
  afterEach(async () => {
    await db.destroy();
    rmSync(dir, { recursive: true, force: true });
  });
  const put = (night: string, counts: unknown) =>
    db
      .insertInto("fleet_daily")
      .values({ night, counts: JSON.stringify(counts), written_at: `${night}T07:00:00.000Z` })
      .execute();

  it("a row with none of the blocks reads each as unmeasured, never throws", async () => {
    await put("2026-10-26", {});
    const [n] = await readOverviewNights(db);
    expect(n!.night).toBe("2026-10-26");
    expect(n!.counts.steps).toEqual({});
    // Review round 2 (C8): the run block too, which the overview reads for a step's
    // last finish.
    expect(n!.counts.run).toBeNull();
    for (const block of ["coverage", "screenouts", "events", "prsMerged", "deps"] as const)
      expect(n!.counts[block]).toEqual({ value: null, reason: "not in this row" });
  });

  it("a night that is not YYYY-MM-DD is left out, and takes no real night's place (#1868)", async () => {
    for (const bad of ["2026-9-30", "9999-99-99", "2026-02-30", "2026-19-39", "zzz"])
      await put(bad, {});
    const real = Array.from({ length: OVERVIEW_NIGHTS }, (_, i) =>
      new Date(Date.UTC(2026, 10, 16) - i * 86_400_000).toISOString().slice(0, 10),
    );
    for (const night of real) await put(night, {});
    expect((await readOverviewNights(db)).map((n) => n.night)).toEqual(real);
  });

  it("the blocks the trends read are guarded too (P1-78h)", async () => {
    await put("2026-10-26", {});
    const [n] = await readOverviewNights(db);
    for (const block of ["sites", "signals", "leads"] as const)
      expect(n!.counts[block]).toEqual({ value: null, reason: "not in this row" });
  });

  it("a block with no value (hand-written as {}) reads as unmeasured too (P1-78h round 2)", async () => {
    const blocks = [
      "coverage",
      "sites",
      "signals",
      "leads",
      "screenouts",
      "events",
      "prsMerged",
      "deps",
    ];
    await put("2026-10-26", Object.fromEntries(blocks.map((b) => [b, {}])));
    const [n] = await readOverviewNights(db);
    for (const block of blocks)
      expect(n!.counts[block as "sites"], block).toEqual({
        value: null,
        reason: "not in this row",
      });
  });

  it("strips the package lists and keeps a failed deps reading's reason", async () => {
    await put("2026-10-25", {
      deps: {
        value: {
          behind: 4,
          sites: {
            recA: { name: "A", packages: ["x@1"] },
            // Not read that night: not one of the sites the sum covers (round 3, O5).
            recB: { name: "B", packages: null },
          },
        },
      },
    });
    await put("2026-10-26", { deps: { value: null, reason: "deps: read failed" } });
    const nights = await readOverviewNights(db);
    expect(nights.map((n) => [n.night, n.counts.deps])).toEqual([
      ["2026-10-26", { value: null, reason: "deps: read failed" }],
      ["2026-10-25", { value: { behind: 4, sitesRead: 1 } }],
    ]);
  });

  it("traffic (P1-87 PR 6): an old row reads it unmeasured, and a visits half with no previous count is malformed", async () => {
    const traffic = { value: { visits: { value: { current: 9 } } } };
    await put("2026-11-16", { traffic });
    await put("2026-11-15", {});
    const [newer, older] = await readOverviewNights(db);
    // Review round 3, Group A: a visits half with no `previous` is not a valid half, so it
    // is not passed through whole. PR 7a review round 1 (A.2): the row carries it, so it is
    // malformed, not not-in-the-row.
    expect(newer!.counts.traffic).toEqual({
      value: {
        visits: { value: null, reason: "malformed reading" },
        search: { value: null, reason: "not in this row" },
      },
    });
    expect(older!.counts.traffic).toEqual({ value: null, reason: "not in this row" });
  });

  // P1-87 PR 7a (#2103): the per-site array is rebuilt from its own fields, never passed through.
  // An entry with no id that is a string, or a half present but not a reading, is left out; a
  // half the row does not carry is unmeasured, as the other blocks are.
  it("the per-site array keeps only each site's id and its halves' counts (#2103)", async () => {
    const window = { startDate: "2026-10-18", endDate: "2026-11-16" };
    const visits = {
      value: {
        current: 1,
        previous: 2,
        currentWindow: window,
        previousWindow: window,
        sitesRead: 1,
        sitesWithProperty: 1,
        daily: [{ date: "2026-11-16", visits: 1 }],
      },
    };
    const search = { value: null, reason: "no site read" };
    await put("2026-11-16", {
      traffic: {
        value: {
          visits,
          search,
          sites: [
            {
              siteId: "a",
              visits: { value: { current: 1, previous: 2, extra: "x" } },
              search: { value: { clicks: 3, impressions: 4, extra: "x" } },
              evil: "<script>",
            },
            { siteId: 5, visits: { value: { current: 1, previous: 2 } }, search },
            {
              siteId: "b",
              visits: { value: null, reason: "no GA" },
              search: { value: { clicks: "x", impressions: 1 } },
            },
            { siteId: "c", visits: { value: { current: 7, previous: 6 } } },
          ],
        },
      },
    });
    const [n] = await readOverviewNights(db);
    expect(n!.counts.traffic.value!.sites).toEqual([
      {
        siteId: "a",
        visits: { value: { current: 1, previous: 2 } },
        search: { value: { clicks: 3, impressions: 4 } },
      },
      {
        siteId: "c",
        visits: { value: { current: 7, previous: 6 } },
        search: { value: null, reason: "not in this row" },
      },
    ]);
  });

  // PR 7a review round 1, group C (g2, g4, g5, g8): a site is kept with a half it did not read
  // (its stored reason), and dropped for a half that is not a reading at all.
  it("a site keeps a half it did not read as unmeasured, and drops one with a half that is not a reading", async () => {
    const window = { startDate: "2026-10-18", endDate: "2026-11-16" };
    const visits = {
      value: {
        current: 1,
        previous: 2,
        currentWindow: window,
        previousWindow: window,
        sitesRead: 1,
        sitesWithProperty: 1,
        daily: [{ date: "2026-11-16", visits: 1 }],
      },
    };
    const search = { value: { clicks: 2, impressions: 20 } };
    await put("2026-11-16", {
      traffic: {
        value: {
          visits,
          search: { value: null, reason: "no site read" },
          sites: [
            // g2: the writer's shape for a site without GA: its visits unmeasured, kept.
            { siteId: "kept", visits: { value: null, reason: "GA not configured" }, search },
            // g4: a half that is not a half, and a half whose value is not a plain object.
            { siteId: "not-a-half", visits: "x", search },
            { siteId: "value-not-object", visits: { value: "x" }, search },
            // g8: a bad visits count (a string) drops the site.
            {
              siteId: "bad-count",
              visits: { value: { current: "x", previous: 1 } },
              search,
            },
          ],
        },
      },
    });
    const [n] = await readOverviewNights(db);
    expect(n!.counts.traffic.value!.sites).toEqual([
      {
        siteId: "kept",
        visits: { value: null, reason: "GA not configured" },
        search: { value: { clicks: 2, impressions: 20 } },
      },
    ]);
  });

  it("a per-site value that is not an array is left out (#2103)", async () => {
    const window = { startDate: "2026-10-18", endDate: "2026-11-16" };
    const visits = {
      value: {
        current: 1,
        previous: 2,
        currentWindow: window,
        previousWindow: window,
        sitesRead: 1,
        sitesWithProperty: 1,
        daily: [{ date: "2026-11-16", visits: 1 }],
      },
    };
    await put("2026-11-16", {
      traffic: { value: { visits, search: { value: null, reason: "x" }, sites: "x" } },
    });
    const [n] = await readOverviewNights(db);
    expect(n!.counts.traffic.value).not.toHaveProperty("sites");
  });

  // Review round 1, Group F: the page ships two nights' per-day series (#2066: before 6am it reads
  // the second) and one per-site array, not 33. The older nights keep their totals and windows.
  it("the traffic rows past the two newest drop the daily series; only the newest keeps the sites", async () => {
    const window = { startDate: "2026-10-18", endDate: "2026-11-16" };
    const block = (n: number) => ({
      visits: {
        value: {
          current: n,
          previous: n - 1,
          currentWindow: window,
          previousWindow: window,
          sitesRead: 2,
          sitesWithProperty: 2,
          daily: [{ date: "2026-11-16", visits: n }],
        },
      },
      search: {
        value: {
          clicks: n,
          impressions: n * 10,
          window,
          sitesRead: 1,
          sitesWithProperty: 1,
          daily: [{ date: "2026-11-14", clicks: n, impressions: n * 10 }],
        },
      },
      sites: [{ siteId: "acme", visits: { value: { current: n, previous: 1 } } }],
    });
    await put("2026-11-16", { traffic: { value: block(9) } });
    await put("2026-11-15", { traffic: { value: block(8) } });
    await put("2026-11-14", { traffic: { value: block(7) } });
    const [newer, second, older] = await readOverviewNights(db);
    const nt = newer!.counts.traffic.value!;
    expect(nt.sites).toHaveLength(1);
    expect(nt.visits.value!.daily).toHaveLength(1);
    expect(nt.search.value!.daily).toHaveLength(1);
    const st = second!.counts.traffic.value!;
    expect(st).not.toHaveProperty("sites");
    expect(st.visits.value!.daily).toEqual([{ date: "2026-11-16", visits: 8 }]);
    expect(st.search.value!.daily).toEqual([{ date: "2026-11-14", clicks: 8, impressions: 80 }]);
    const ot = older!.counts.traffic.value!;
    expect(ot).not.toHaveProperty("sites");
    expect(ot.visits.value).not.toHaveProperty("daily");
    expect(ot.search.value).not.toHaveProperty("daily");
    expect(ot.visits.value).toMatchObject({ current: 7, previous: 6 });
    expect(ot.search.value).toMatchObject({ clicks: 7, impressions: 70 });
    // Review round 4, Group A (major 1): every key each half keeps is pinned, with `daily` only
    // on the newest row.
    expect(ot.visits.value).toEqual({
      current: 7,
      previous: 6,
      currentWindow: window,
      previousWindow: window,
      sitesRead: 2,
      sitesWithProperty: 2,
    });
    expect(ot.search.value).toEqual({
      clicks: 7,
      impressions: 70,
      window,
      sitesRead: 1,
      sitesWithProperty: 1,
    });
    expect(nt.visits.value).toEqual({
      current: 9,
      previous: 8,
      currentWindow: window,
      previousWindow: window,
      sitesRead: 2,
      sitesWithProperty: 2,
      daily: [{ date: "2026-11-16", visits: 9 }],
    });
    expect(nt.search.value).toEqual({
      clicks: 9,
      impressions: 90,
      window,
      sitesRead: 1,
      sitesWithProperty: 1,
      daily: [{ date: "2026-11-14", clicks: 9, impressions: 90 }],
    });
  });
});

// Review round 2, Group A: a partial older row never throws the page, and a failed newest
// night keeps the series of the newest row that holds one.
describe("readOverviewNights keeps the traffic series whole on the newest row with a value", () => {
  let dir: string;
  let db: Db;
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "overview-traffic-"));
    db = await openDb({ url: `file:${join(dir, "db.sqlite")}` });
  });
  afterEach(async () => {
    await db.destroy();
    rmSync(dir, { recursive: true, force: true });
  });
  const put = (night: string, counts: unknown) =>
    db
      .insertInto("fleet_daily")
      .values({ night, counts: JSON.stringify(counts), written_at: `${night}T07:00:00.000Z` })
      .execute();
  const window = { startDate: "2026-10-18", endDate: "2026-11-16" };
  const block = (n: number) => ({
    visits: {
      value: {
        current: n,
        previous: n - 1,
        currentWindow: window,
        previousWindow: window,
        sitesRead: 2,
        sitesWithProperty: 2,
        daily: [{ date: "2026-11-16", visits: n }],
      },
    },
    search: {
      value: {
        clicks: n,
        impressions: n * 10,
        window,
        sitesRead: 1,
        sitesWithProperty: 1,
        daily: [{ date: "2026-11-14", clicks: n, impressions: n * 10 }],
      },
    },
    sites: [{ siteId: "acme", visits: { value: { current: n, previous: 1 } } }],
  });

  it("an older row with a bare value and one with only visits never throw; the newest keeps its series", async () => {
    await put("2026-11-16", { traffic: { value: block(9) } });
    await put("2026-11-15", { traffic: { value: {} } });
    await put("2026-11-14", {
      traffic: { value: { visits: { value: { current: 3 } } } },
    });
    const nights = await readOverviewNights(db);
    expect(nights).toHaveLength(3);
    const [newer, bare, partial] = nights;
    expect(newer!.counts.traffic.value!.visits.value!.daily).toHaveLength(1);
    expect(newer!.counts.traffic.value!.sites).toHaveLength(1);
    expect(bare!.counts.traffic.value!.visits).toEqual({ value: null, reason: "not in this row" });
    expect(bare!.counts.traffic.value!.search).toEqual({ value: null, reason: "not in this row" });
    // Review round 3, Group A: no `previous` count, so the half is not valid. PR 7a round 1
    // (A.2): it is carried, so it reads as malformed.
    expect(partial!.counts.traffic.value!.visits).toEqual({
      value: null,
      reason: "malformed reading",
    });
    expect(partial!.counts.traffic.value!.search).toEqual({
      value: null,
      reason: "not in this row",
    });
  });

  // P1-87 PR 7a, review round 1 (A.2): a half the row carries whose value is not a reading is
  // malformed, not "not in this row" (which reads as "not collected" on the page).
  it("a stored half with a value that is not a reading is malformed, and a missing one is not in the row", async () => {
    const b = block(9);
    (b.search.value as { clicks: number }).clicks = -1;
    (b.visits.value as { current: unknown }).current = "x";
    await put("2026-11-16", { traffic: { value: b } });
    await put("2026-11-15", {
      traffic: { value: { visits: { value: null, reason: "no site read" } } },
    });
    const [n, older] = await readOverviewNights(db);
    expect(n!.counts.traffic.value!.search).toEqual({ value: null, reason: "malformed reading" });
    expect(n!.counts.traffic.value!.visits).toEqual({ value: null, reason: "malformed reading" });
    expect(older!.counts.traffic.value!.search).toEqual({ value: null, reason: "not in this row" });
  });

  it("a failed newest traffic night keeps the series of the night before that holds one", async () => {
    const failed = { value: null, reason: "GA not configured" };
    await put("2026-11-16", { traffic: failed });
    await put("2026-11-15", { traffic: { value: block(7) } });
    await put("2026-11-14", { traffic: { value: block(5) } });
    await put("2026-11-13", { traffic: { value: block(3) } });
    const [newer, before, second, threeBack] = await readOverviewNights(db);
    expect(newer!.counts.traffic).toEqual(failed);
    const bt = before!.counts.traffic.value!;
    expect(bt.visits.value!.daily).toHaveLength(1);
    expect(bt.search.value!.daily).toHaveLength(1);
    expect(bt.sites).toHaveLength(1);
    expect(second!.counts.traffic.value!.visits.value!.daily).toHaveLength(1);
    expect(second!.counts.traffic.value!.search.value!.daily).toHaveLength(1);
    const tt = threeBack!.counts.traffic.value!;
    expect(tt).not.toHaveProperty("sites");
    expect(tt.visits.value).not.toHaveProperty("daily");
    expect(tt.search.value).not.toHaveProperty("daily");
  });
});

// Review round 3, Group A: each half is normalised on its own, and each half's series sits on
// the newest night that read that half. A row is never taken whole, so a failed newest night
// (or a malformed one) cannot blank a series an older night still holds.
describe("readOverviewNights normalises each half, and places each series on the night that read it", () => {
  let dir: string;
  let db: Db;
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "overview-halves-"));
    db = await openDb({ url: `file:${join(dir, "db.sqlite")}` });
  });
  afterEach(async () => {
    await db.destroy();
    rmSync(dir, { recursive: true, force: true });
  });
  const put = (night: string, counts: unknown) =>
    db
      .insertInto("fleet_daily")
      .values({ night, counts: JSON.stringify(counts), written_at: `${night}T07:00:00.000Z` })
      .execute();
  const NOT_IN_ROW = { value: null, reason: "not in this row" };
  const MALFORMED = { value: null, reason: "malformed reading" };
  const window = { startDate: "2026-10-18", endDate: "2026-11-16" };
  const block = (n: number) => ({
    visits: {
      value: {
        current: n,
        previous: n - 1,
        currentWindow: window,
        previousWindow: window,
        sitesRead: 2,
        sitesWithProperty: 2,
        daily: [{ date: "2026-11-16", visits: n }],
      },
    },
    search: {
      value: {
        clicks: n,
        impressions: n * 10,
        window,
        sitesRead: 1,
        sitesWithProperty: 1,
        daily: [{ date: "2026-11-14", clicks: n, impressions: n * 10 }],
      },
    },
    sites: [{ siteId: "acme", visits: { value: { current: n, previous: 1 } } }],
  });
  const acme = {
    id: "acme",
    url: "https://acme.example/",
    ga4PropertyId: "100001",
    searchConsoleProperty: null,
  };

  // The writer's own failure shapes, built by the writer (not by hand).
  it("a newest row the writer stores with GA not configured keeps the night before's series", async () => {
    const unconfigured = await readTraffic([acme], "2026-11-16", null);
    await put("2026-11-16", { traffic: { value: unconfigured } });
    await put("2026-11-15", { traffic: { value: block(7) } });
    await put("2026-11-14", { traffic: { value: block(5) } });
    const [newer, before, second] = await readOverviewNights(db);
    // The unread night takes neither of the two places.
    expect(second!.counts.traffic.value!.visits.value!.daily).toHaveLength(1);
    expect(second!.counts.traffic.value!.search.value!.daily).toHaveLength(1);
    const nt = newer!.counts.traffic.value!;
    expect(nt.visits).toEqual(unconfigured.visits);
    expect(nt.search).toEqual(unconfigured.search);
    expect(nt).not.toHaveProperty("sites");
    const bt = before!.counts.traffic.value!;
    expect(bt.visits.value!.daily).toHaveLength(1);
    expect(bt.search.value!.daily).toHaveLength(1);
    expect(bt.sites).toHaveLength(1);
  });

  it("a newest row where every read threw keeps the night before's series", async () => {
    const failing = {
      visits: async () => {
        throw new Error("invalid_grant");
      },
      search: async () => {
        throw new Error("invalid_grant");
      },
    };
    const failed = await readTraffic([acme], "2026-11-16", failing);
    await put("2026-11-16", { traffic: { value: failed } });
    await put("2026-11-15", { traffic: { value: block(7) } });
    const [newer, before] = await readOverviewNights(db);
    const nt = newer!.counts.traffic.value!;
    expect(nt.visits).toEqual(failed.visits);
    expect(nt.search).toEqual(failed.search);
    expect(nt.visits.value).toBeNull();
    expect(nt.search.value).toBeNull();
    expect(before!.counts.traffic.value!.visits.value!.daily).toHaveLength(1);
    expect(before!.counts.traffic.value!.search.value!.daily).toHaveLength(1);
    expect(before!.counts.traffic.value!.sites).toHaveLength(1);
  });

  // The page reads the newest night that read the half, so this reads as malformed there
  // (traffic.ssr.test.ts); the older night's copy is for before 6am (#2066).
  it("a newest half whose daily is malformed carries none, and the night before keeps its own (#2104)", async () => {
    const newest = block(9);
    (newest.visits.value as Record<string, unknown>).daily = "x";
    (newest.search.value as Record<string, unknown>).daily = null;
    await put("2026-11-16", { traffic: { value: newest } });
    await put("2026-11-15", { traffic: { value: block(7) } });
    await put("2026-11-14", { traffic: { value: block(5) } });
    const [a, b, c] = (await readOverviewNights(db)).map((n) => n.counts.traffic.value!);
    expect(a!.visits.value!.current).toBe(9);
    // The malformed night was read, so it holds one of the two places.
    expect(c!.visits.value).not.toHaveProperty("daily");
    expect(c!.search.value).not.toHaveProperty("daily");
    expect(a!.visits.value).not.toHaveProperty("daily");
    expect(a!.search.value).not.toHaveProperty("daily");
    expect(b!.visits.value!.daily).toEqual([{ date: "2026-11-16", visits: 7 }]);
    expect(b!.search.value!.daily).toEqual([{ date: "2026-11-14", clicks: 7, impressions: 70 }]);
  });

  it("each half's series is on the two newest nights that read that half", async () => {
    const failedSearch = { value: null, reason: "search read failed" };
    // Review round 4, Group A (major 3): both rows carry sites, of different lengths.
    // #2107: each site carries both halves, as the writer stores them.
    const twoSites = [
      { siteId: "acme", visits: { value: { current: 9, previous: 1 } }, search: block(9).search },
      { siteId: "beta", visits: { value: { current: 4, previous: 0 } }, search: block(9).search },
    ];
    await put("2026-11-16", {
      traffic: { value: { visits: block(9).visits, search: failedSearch, sites: twoSites } },
    });
    await put("2026-11-15", { traffic: { value: block(7) } });
    await put("2026-11-14", { traffic: { value: block(5) } });
    const [newer, before, third] = await readOverviewNights(db);
    const nt = newer!.counts.traffic.value!;
    expect(nt.visits.value!.daily).toHaveLength(1);
    // #2113: "search read failed" is free text, so it reads as not readable.
    expect(nt.search).toEqual({ value: null, reason: "not readable" });
    // The per-site search half keeps its clicks and impressions only.
    const siteSearch = { value: { clicks: 9, impressions: 90 } };
    expect(nt.sites).toEqual([
      { siteId: "acme", visits: { value: { current: 9, previous: 1 } }, search: siteSearch },
      { siteId: "beta", visits: { value: { current: 4, previous: 0 } }, search: siteSearch },
    ]);
    const bt = before!.counts.traffic.value!;
    expect(bt.visits.value!.daily).toHaveLength(1);
    expect(bt.search.value!.daily).toHaveLength(1);
    expect(bt).not.toHaveProperty("sites");
    const tt = third!.counts.traffic.value!;
    expect(tt.visits.value).not.toHaveProperty("daily");
    expect(tt.search.value!.daily).toHaveLength(1);
  });

  // Review round 4, Group A (major 3), the mirror: the newest night read search and failed visits,
  // so the sites are on it. The night before keeps both series (two nights a half), and loses the sites.
  it("a newest night that read search and failed visits holds the sites, and the night before does not", async () => {
    // #2107: the writer stores "no site read" for one failed half, and each site carries both.
    const failedVisits = { value: null, reason: "no site read" };
    const newestSites = [
      {
        siteId: "acme",
        visits: { value: { current: 3, previous: 2 } },
        search: { value: { clicks: 3, impressions: 30 } },
      },
      {
        siteId: "beta",
        visits: { value: { current: 1, previous: 0 } },
        search: { value: { clicks: 1, impressions: 5 } },
      },
    ];
    await put("2026-11-16", {
      traffic: { value: { visits: failedVisits, search: block(9).search, sites: newestSites } },
    });
    await put("2026-11-15", { traffic: { value: block(7) } });
    const [newer, before] = await readOverviewNights(db);
    const nt = newer!.counts.traffic.value!;
    expect(nt.visits).toEqual(failedVisits);
    expect(nt.search.value!.daily).toHaveLength(1);
    expect(nt.sites).toEqual(newestSites);
    const bt = before!.counts.traffic.value!;
    expect(bt.visits.value!.daily).toHaveLength(1);
    expect(bt.search.value!.daily).toHaveLength(1);
    expect(bt).not.toHaveProperty("sites");
  });

  // Malformed newest blocks: each reads as not in the row (or, where the row carries a half
  // whose value is not a reading, as malformed), and the night before keeps both series. None
  // of them throws the page.
  it.each([
    ["{}", {}, NOT_IN_ROW],
    ["[]", [], NOT_IN_ROW],
    ['"x"', "x", NOT_IN_ROW],
    ["5", 5, NOT_IN_ROW],
    ["{visits: null}", { visits: null }, MALFORMED],
    ['{visits: {value: "x"}}', { visits: { value: "x" } }, MALFORMED],
  ])(
    "a newest block of %s reads its visits as %j, and the night before keeps both series",
    async (_name, value, visitsWant) => {
      await put("2026-11-16", { traffic: { value } });
      await put("2026-11-15", { traffic: { value: block(7) } });
      const [newer, before] = await readOverviewNights(db);
      const t = newer!.counts.traffic;
      if (t.value === null) expect(t).toEqual(NOT_IN_ROW);
      else {
        expect(t.value.visits).toEqual(visitsWant);
        expect(t.value.search).toEqual(NOT_IN_ROW);
      }
      const bt = before!.counts.traffic.value!;
      expect(bt.visits.value!.daily).toHaveLength(1);
      expect(bt.search.value!.daily).toHaveLength(1);
    },
  );

  // Review round 2, Group A (correctness, major): a half the row carries that is not a reading
  // (a number, an object without `value`, an array, null) is malformed, never "not in this row".
  // Only a half the row does not carry at all is not in the row, and the other half stays so.
  it.each([
    ["visits 5", { visits: 5 }, "visits"],
    ["visits {}", { visits: {} }, "visits"],
    ["visits []", { visits: [] }, "visits"],
    ["visits null", { visits: null }, "visits"],
    ["search 5", { search: 5 }, "search"],
    ["search {}", { search: {} }, "search"],
    ["search []", { search: [] }, "search"],
    ["search null", { search: null }, "search"],
  ] as const)(
    "a newest row whose %s half is malformed, not not-in-row, and the night before keeps both series",
    async (_name, halves, bad) => {
      await put("2026-11-16", { traffic: { value: halves } });
      await put("2026-11-15", { traffic: { value: block(7) } });
      const [newer, before] = await readOverviewNights(db);
      const nt = newer!.counts.traffic.value!;
      expect(nt[bad]).toEqual(MALFORMED);
      const other = bad === "visits" ? "search" : "visits";
      expect(nt[other]).toEqual(NOT_IN_ROW);
      const bt = before!.counts.traffic.value!;
      expect(bt.visits.value!.daily).toHaveLength(1);
      expect(bt.search.value!.daily).toHaveLength(1);
    },
  );

  // Review round 4, Group A (major 2): the search half's required counts and the visits half's
  // `current` are each checked. The half that lacks one is malformed (PR 7a round 1, A.2: the
  // row carries it), and the night before keeps both series.
  it.each([
    ["search {}", { search: { value: {} } }, "search"],
    ["search with only clicks", { search: { value: { clicks: 1 } } }, "search"],
    ["search with only impressions", { search: { value: { impressions: 1 } } }, "search"],
    ["visits with only previous", { visits: { value: { previous: 1 } } }, "visits"],
  ] as const)(
    "a newest row whose %s is malformed, and the night before keeps both series",
    async (_name, halves, bad) => {
      await put("2026-11-16", { traffic: { value: halves } });
      await put("2026-11-15", { traffic: { value: block(7) } });
      const [newer, before] = await readOverviewNights(db);
      expect(newer!.counts.traffic.value![bad]).toEqual(MALFORMED);
      const bt = before!.counts.traffic.value!;
      expect(bt.visits.value!.daily).toHaveLength(1);
      expect(bt.search.value!.daily).toHaveLength(1);
    },
  );

  it("an older row's failed visits half with the writer's no-GA4 reason keeps it", async () => {
    await put("2026-11-16", { traffic: { value: block(9) } });
    await put("2026-11-15", {
      traffic: {
        value: { visits: { value: null, reason: "no GA4 property" }, search: NOT_IN_ROW },
      },
    });
    const [, older] = await readOverviewNights(db);
    expect(older!.counts.traffic.value!.visits).toEqual({
      value: null,
      reason: "no GA4 property",
    });
  });

  // A stored failed half keeps its reason, on the newest row and on an older one.
  it("an older row's failed visits half keeps its stored reason", async () => {
    await put("2026-11-16", { traffic: { value: block(9) } });
    await put("2026-11-15", {
      traffic: {
        value: { visits: { value: null, reason: "no site read" }, search: NOT_IN_ROW },
      },
    });
    const [, older] = await readOverviewNights(db);
    expect(older!.counts.traffic.value!.visits).toEqual({
      value: null,
      reason: "no site read",
    });
  });

  it("an older row's failed search half keeps its stored reason", async () => {
    await put("2026-11-16", { traffic: { value: block(9) } });
    await put("2026-11-15", {
      traffic: {
        value: {
          visits: NOT_IN_ROW,
          search: { value: null, reason: "no Search Console property" },
        },
      },
    });
    const [, older] = await readOverviewNights(db);
    expect(older!.counts.traffic.value!.search).toEqual({
      value: null,
      reason: "no Search Console property",
    });
  });

  it("a newest row's failed half keeps its stored reason", async () => {
    await put("2026-11-16", {
      traffic: {
        value: { visits: { value: null, reason: "GA not configured" }, search: NOT_IN_ROW },
      },
    });
    const [newer] = await readOverviewNights(db);
    expect(newer!.counts.traffic.value!.visits).toEqual({
      value: null,
      reason: "GA not configured",
    });
  });

  // The string value: spreading a string copied its characters as keys ("0", "1", ...).
  it("an older row whose block value is a string reads as not in the row, with no character keys", async () => {
    await put("2026-11-16", { traffic: { value: block(9) } });
    await put("2026-11-15", { traffic: { value: "x" } });
    const [, older] = await readOverviewNights(db);
    expect(older!.counts.traffic).toEqual(NOT_IN_ROW);
    expect(JSON.stringify(older!.counts.traffic)).not.toContain('"0"');
  });
});

// #2105, #2113 (1), #2106: a block or half stored with no string reason, or with a reason the
// writer never stores, reads as a fixed reason; a count below 0 is malformed, not dropped.
describe("readOverviewNights keeps only the fixed reasons, and reads a missing one as not readable", () => {
  let dir: string;
  let db: Db;
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "overview-reasons-"));
    db = await openDb({ url: `file:${join(dir, "db.sqlite")}` });
  });
  afterEach(async () => {
    await db.destroy();
    rmSync(dir, { recursive: true, force: true });
  });
  const put = (night: string, counts: unknown) =>
    db
      .insertInto("fleet_daily")
      .values({ night, counts: JSON.stringify(counts), written_at: `${night}T07:00:00.000Z` })
      .execute();
  const NOT_READABLE = { value: null, reason: "not readable" };
  const window = { startDate: "2026-10-18", endDate: "2026-11-16" };
  const block = (n: number) => ({
    visits: {
      value: {
        current: n,
        previous: n - 1,
        currentWindow: window,
        previousWindow: window,
        sitesRead: 2,
        sitesWithProperty: 2,
        daily: [{ date: "2026-11-16", visits: n }],
      },
    },
    search: {
      value: {
        clicks: n,
        impressions: n * 10,
        window,
        sitesRead: 1,
        sitesWithProperty: 1,
        daily: [{ date: "2026-11-14", clicks: n, impressions: n * 10 }],
      },
    },
  });

  // #2105: a null block with no reason, or a non-string one, is not passed through.
  it("a null block with no reason, or a non-string one, reads as not readable", async () => {
    await put("2026-11-16", {
      coverage: { value: null },
      leads: { value: null, reason: 42 },
      traffic: { value: null },
    });
    const [n] = await readOverviewNights(db);
    expect(n!.counts.coverage).toEqual(NOT_READABLE);
    expect(n!.counts.leads).toEqual(NOT_READABLE);
    expect(n!.counts.traffic).toEqual(NOT_READABLE);
  });

  // #2105: the other blocks keep the string reason they store.
  it("a null block with a string reason keeps it on the blocks other than traffic", async () => {
    await put("2026-11-16", { coverage: { value: null, reason: "never read" } });
    const [n] = await readOverviewNights(db);
    expect(n!.counts.coverage).toEqual({ value: null, reason: "never read" });
  });

  // #2113 (1): a stored reason that is not one of the fixed set never reaches the page.
  it("a traffic half, block or site half with a free-text reason reads as not readable", async () => {
    const leak = "traffic: Request failed for ga4 with 403 Forbidden";
    await put("2026-11-16", {
      traffic: {
        value: {
          visits: { value: null, reason: leak },
          search: block(1).search,
          sites: [
            { siteId: "acme", visits: { value: null, reason: leak }, search: NOT_IN_ROW_LIKE },
          ],
        },
      },
    });
    const [n] = await readOverviewNights(db);
    const t = n!.counts.traffic.value!;
    expect(t.visits).toEqual(NOT_READABLE);
    expect(t.search.value).not.toBeNull();
    expect(t.sites).toEqual([{ siteId: "acme", visits: NOT_READABLE, search: NOT_IN_ROW_LIKE }]);
    expect(JSON.stringify(n!.counts.traffic)).not.toContain("Forbidden");
  });

  it("a traffic block whose whole reason is free text reads as not readable", async () => {
    await put("2026-11-16", { traffic: { value: null, reason: "secret" } });
    const [n] = await readOverviewNights(db);
    expect(n!.counts.traffic).toEqual(NOT_READABLE);
  });

  // #2106: a failed half whose reason is not a string reads as not readable.
  it("an older row's failed visits half with a non-string reason reads as not readable", async () => {
    await put("2026-11-16", { traffic: { value: block(9) } });
    await put("2026-11-15", {
      traffic: { value: { visits: { value: null, reason: 5 }, search: NOT_IN_ROW_LIKE } },
    });
    const [, older] = await readOverviewNights(db);
    expect(older!.counts.traffic.value!.visits).toEqual(NOT_READABLE);
  });

  // #2106: a count below 0 is a bad reading (malformed), and the night before keeps its series.
  // The issue asked for "not in this row"; the reader's own rule (P1-87 PR 7a) is that a half
  // the row carries that is not a reading is malformed, so that is what is pinned.
  it("a newest visits count below 0 is malformed, and the night before keeps its daily series", async () => {
    await put("2026-11-16", {
      traffic: {
        value: {
          visits: { value: { current: -1, previous: 0 } },
          search: NOT_IN_ROW_LIKE,
        },
      },
    });
    await put("2026-11-15", { traffic: { value: block(7) } });
    const [newer, before] = await readOverviewNights(db);
    expect(newer!.counts.traffic.value!.visits).toEqual({
      value: null,
      reason: "malformed reading",
    });
    expect(before!.counts.traffic.value!.visits.value!.daily).toHaveLength(1);
  });
});

const NOT_IN_ROW_LIKE = { value: null, reason: "not in this row" } as const;

// #1865: `notified` keeps its meaning (a sent lead still new, read or archived). `notifiedEver`
// counts every sent lead whatever its status, so it only rises: a lead later marked spam or
// restored leaves `notified` and not `notifiedEver`.
describe("readLeads counts the sent-on total whatever the status (#1865)", () => {
  let dir: string;
  let db: Db;
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "overview-leads-"));
    db = await openDb({ url: `file:${join(dir, "db.sqlite")}` });
  });
  afterEach(async () => {
    await db.destroy();
    rmSync(dir, { recursive: true, force: true });
  });
  const sub = (id: string, status: string, notify_status: string) =>
    db
      .insertInto("submissions")
      .values({
        id,
        site_id: "acme",
        form_type: "contact",
        name: "Pat",
        email: `${id}@example.com`,
        message: "hi",
        status,
        notify_status,
        submitted_at: "2026-11-16T10:00:00.000Z",
      } as never)
      .execute();

  it("notified leaves a lead marked spam, and notifiedEver keeps it", async () => {
    await sub("a", "new", "sent");
    await sub("b", "read", "sent");
    await sub("c", "spam", "sent");
    await sub("d", "new", "failed");
    const l = await readLeads(db);
    expect(l.notified).toBe(2);
    expect(l.notifiedEver).toBe(3);
  });
});
