/**
 * #2087: the nightly run's real start. The clock fires at 06:07Z, but on a night it misses,
 * GitHub's fallback starts the run hours later, so the bar reads the run's start from a
 * row `fleet-nightly-start.yml` records (`nightly_starts`). These are the decisions in
 * src/fleet-daily/start.ts, over a local database with the real migrations.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "kysely";
import { githubStartReads, isMainRun, recordStart } from "../../scripts/nightly-start.mjs";
import { DISPATCHER, NIGHTLIES } from "../../scripts/nightly-conductor.mjs";
import { createClient, type Client } from "@libsql/client";
import { runMigrations } from "../../src/db/migrate.js";
import { kyselyOverClient, openDb, type Db } from "../../src/db/client.js";
import {
  readNightlyStart,
  recordNightlyStart,
  watchStart,
  WATCH_MINUTES,
  POLL_SECONDS,
  type WatchDeps,
} from "../../src/fleet-daily/start.js";

let client: Client;
let db: Db;

beforeEach(async () => {
  client = createClient({ url: ":memory:" });
  await runMigrations(client);
  db = await kyselyOverClient(client);
});

describe("recordNightlyStart and readNightlyStart: the night a start belongs to", () => {
  it("reads null before any start is recorded", async () => {
    expect(await readNightlyStart(db)).toBeNull();
  });

  it("files a start after 06:07Z under that day's night, and one before it under the night before", async () => {
    // 06:08Z on the 27th: the clock's own pass has begun, so its night is the 27th's.
    await recordNightlyStart(db, { startedAt: "2026-12-27T06:08:00Z", runId: 10 });
    expect(await readNightlyStart(db)).toEqual({
      night: "2026-12-26",
      startedAt: "2026-12-27T06:08:00.000Z",
    });
    // 06:06Z on the 27th: the run is still the 26th's cron, whose night is the 25th's.
    await recordNightlyStart(db, { startedAt: "2026-12-27T06:06:00Z", runId: 11 });
    const rows = await client.execute(
      "SELECT night, run_id FROM nightly_starts ORDER BY night DESC",
    );
    expect(rows.rows.map((r) => [r.night, r.run_id])).toEqual([
      ["2026-12-26", 10],
      ["2026-12-25", 11],
    ]);
  });

  it("files the 02:17Z fallback under the night its clock belonged to", async () => {
    // 02:17Z on the 27th is 6:17pm PT on the 26th: the run of the 26th's 06:07Z cron (10:07pm
    // PT on the 25th), so its night is the 25th's.
    await recordNightlyStart(db, { startedAt: "2026-12-27T02:17:00Z", runId: 12 });
    expect(await readNightlyStart(db)).toEqual({
      night: "2026-12-25",
      startedAt: "2026-12-27T02:17:00.000Z",
    });
  });

  it("an older start never replaces a newer one for the same night", async () => {
    await recordNightlyStart(db, { startedAt: "2026-12-27T03:00:00Z", runId: 20 });
    await recordNightlyStart(db, { startedAt: "2026-12-27T02:17:00Z", runId: 21 });
    expect(await readNightlyStart(db)).toEqual({
      night: "2026-12-25",
      startedAt: "2026-12-27T03:00:00.000Z",
    });
    const rows = await client.execute("SELECT run_id FROM nightly_starts");
    expect(rows.rows.map((r) => r.run_id)).toEqual([20]);
  });

  it("a newer start replaces an older one for the same night", async () => {
    await recordNightlyStart(db, { startedAt: "2026-12-27T02:17:00Z", runId: 30 });
    await recordNightlyStart(db, { startedAt: "2026-12-27T03:00:00Z", runId: 31 });
    const rows = await client.execute("SELECT run_id FROM nightly_starts");
    expect(rows.rows.map((r) => r.run_id)).toEqual([31]);
  });

  it("reads the newest night, not the first one written", async () => {
    await recordNightlyStart(db, { startedAt: "2026-12-27T02:17:00Z", runId: 40 });
    await recordNightlyStart(db, { startedAt: "2026-12-28T06:09:00Z", runId: 41 });
    expect((await readNightlyStart(db))?.night).toBe("2026-12-27");
  });

  it("reads null when the newest start does not parse", async () => {
    await client.execute(
      "INSERT INTO nightly_starts (night, started_at, run_id) VALUES ('2026-12-26', 'not a time', 1)",
    );
    expect(await readNightlyStart(db)).toBeNull();
  });

  it("refuses a start that is not a time, rather than filing it under no night", async () => {
    await expect(recordNightlyStart(db, { startedAt: "yesterday", runId: 1 })).rejects.toThrow();
  });
});

/** A clock the watch reads and its sleep advances, so a poll sequence is exact. */
function harness(
  looks: Array<{ dispatched: boolean | "throw"; status: string | "throw" }>,
  startedAt = "2026-12-27T02:17:00Z",
) {
  let now = Date.parse("2026-12-27T02:17:30Z");
  let poll = 0;
  const seen: string[] = [];
  const at = (): { dispatched: boolean | "throw"; status: string | "throw" } =>
    looks[Math.min(poll, looks.length - 1)]!;
  const deps: WatchDeps = {
    startedAt,
    clock: () => now,
    sleep: async (ms) => {
      now += ms;
      poll++;
    },
    firstDispatchedSince: async (since) => {
      seen.push(`dispatch ${since}`);
      const v = at().dispatched;
      if (v === "throw") throw new Error("GitHub 502");
      return v;
    },
    runStatus: async () => {
      seen.push("status");
      const v = at().status;
      if (v === "throw") throw new Error("GitHub 502");
      return v;
    },
  };
  return { deps, seen, polls: () => poll };
}

describe("watchStart: when the run's first nightly began", () => {
  it("is 'started' once the first nightly was dispatched since the run began", async () => {
    const h = harness([
      { dispatched: false, status: "in_progress" },
      { dispatched: true, status: "in_progress" },
    ]);
    expect(await watchStart(h.deps)).toBe("started");
    expect(h.seen[0]).toBe("dispatch 2026-12-27T02:17:00Z");
  });

  it("is 'nothing' when the run completed with no such dispatch (the guard's skip run)", async () => {
    const h = harness([{ dispatched: false, status: "completed" }]);
    expect(await watchStart(h.deps)).toBe("nothing");
  });

  it("is 'unknown' after ten minutes with the run still going and nothing dispatched", async () => {
    const h = harness([{ dispatched: false, status: "in_progress" }]);
    expect(await watchStart(h.deps)).toBe("unknown");
    expect(WATCH_MINUTES).toBe(10);
    expect(POLL_SECONDS).toBeGreaterThan(0);
    expect(h.polls()).toBeGreaterThan(1);
  });

  it("checks for the dispatch once more when a poll sees the run completed, so a dispatch that lands on that last look is 'started'", async () => {
    let calls = 0;
    const deps: WatchDeps = {
      startedAt: "2026-12-27T02:17:00Z",
      clock: () => 0,
      sleep: async () => {},
      // The first look finds nothing; the run has completed by the time of the recheck,
      // which finds the dispatch.
      firstDispatchedSince: async () => {
        calls++;
        return calls >= 2;
      },
      runStatus: async () => "completed",
    };
    expect(await watchStart(deps)).toBe("started");
    expect(calls).toBe(2);
  });

  it("says 'nothing' only after the recheck also finds no dispatch", async () => {
    let calls = 0;
    const deps: WatchDeps = {
      startedAt: "2026-12-27T02:17:00Z",
      clock: () => 0,
      sleep: async () => {},
      firstDispatchedSince: async () => {
        calls++;
        return false;
      },
      runStatus: async () => "completed",
    };
    expect(await watchStart(deps)).toBe("nothing");
    expect(calls).toBe(2);
  });

  it("retries a failed read at the next poll, never fatal: a failed status then success is decided", async () => {
    const h = harness([
      { dispatched: false, status: "throw" },
      { dispatched: false, status: "completed" },
    ]);
    expect(await watchStart(h.deps)).toBe("nothing");
    expect(h.polls()).toBe(1);
  });

  it("retries a failed dispatch read: a throw never reads as 'nothing'", async () => {
    const h = harness([
      { dispatched: "throw", status: "completed" },
      { dispatched: true, status: "completed" },
    ]);
    expect(await watchStart(h.deps)).toBe("started");
    expect(h.polls()).toBe(1);
  });
});

describe("githubStartReads: the run's first nightly, as GitHub lists it", () => {
  const RUN = "2026-12-27T02:17:00Z";
  /** A fetch that answers every path with `body`, and records each URL it was asked for. */
  function fakeFetch(body: unknown, ok = true) {
    const asked: string[] = [];
    const fetch = (async (url: string) => {
      asked.push(String(url));
      return new Response(JSON.stringify(body), { status: ok ? 200 : 502 });
    }) as typeof globalThis.fetch;
    return { fetch, asked };
  }

  it("asks for the first nightly's dispatches on main since the run began", async () => {
    const f = fakeFetch({ workflow_runs: [] });
    await githubStartReads(f.fetch, "t", "reddoorla/reddoor-maintenance").firstDispatchedSince(RUN);
    expect(f.asked).toHaveLength(1);
    expect(f.asked[0]).toBe(
      `https://api.github.com/repos/reddoorla/reddoor-maintenance/actions/workflows/${NIGHTLIES[0]!.file}/runs?event=workflow_dispatch&branch=main&created=${encodeURIComponent(`>=${RUN}`)}&per_page=20`,
    );
  });

  it("counts only the dispatcher's own dispatch, not a person's run of the same workflow", async () => {
    const mine = fakeFetch({ workflow_runs: [{ actor: { login: DISPATCHER } }] });
    expect(await githubStartReads(mine.fetch, "t", "o/r").firstDispatchedSince(RUN)).toBe(true);
    const human = fakeFetch({ workflow_runs: [{ actor: { login: "someone" } }] });
    expect(await githubStartReads(human.fetch, "t", "o/r").firstDispatchedSince(RUN)).toBe(false);
  });

  it("reads the run's status", async () => {
    const f = fakeFetch({ status: "completed" });
    expect(await githubStartReads(f.fetch, "t", "o/r").runStatus(7)).toBe("completed");
    expect(f.asked[0]).toBe("https://api.github.com/repos/o/r/actions/runs/7");
  });

  it("throws on a failed read, so the watch retries it at the next poll", async () => {
    const f = fakeFetch({ message: "bad gateway" }, false);
    await expect(githubStartReads(f.fetch, "t", "o/r").runStatus(7)).rejects.toThrow(/502/);
  });

  it("reads the conduct job's start in this attempt, the run's own start being queued until then", async () => {
    const f = fakeFetch({ jobs: [{ name: "conduct", started_at: "2026-12-26T06:50:00Z" }] });
    expect(await githubStartReads(f.fetch, "t", "o/r").conductStartedAt(7, 2)).toBe(
      "2026-12-26T06:50:00Z",
    );
    expect(f.asked[0]).toBe(
      "https://api.github.com/repos/o/r/actions/runs/7/attempts/2/jobs?per_page=10",
    );
  });

  it("reads null for the conduct job when it is absent or its start does not parse", async () => {
    const other = fakeFetch({ jobs: [{ name: "build", started_at: "2026-12-26T06:50:00Z" }] });
    expect(await githubStartReads(other.fetch, "t", "o/r").conductStartedAt(7, 1)).toBeNull();
    const bad = fakeFetch({ jobs: [{ name: "conduct", started_at: "soon" }] });
    expect(await githubStartReads(bad.fetch, "t", "o/r").conductStartedAt(7, 1)).toBeNull();
    const none = fakeFetch({ jobs: [{ name: "conduct" }] });
    expect(await githubStartReads(none.fetch, "t", "o/r").conductStartedAt(7, 1)).toBeNull();
  });

  it("throws on a failed jobs read, which recordStart answers with the run's own start", async () => {
    const f = fakeFetch({ message: "bad gateway" }, false);
    await expect(githubStartReads(f.fetch, "t", "o/r").conductStartedAt(7, 1)).rejects.toThrow(
      /502/,
    );
  });
});

describe("recordStart: the script's decisions, over fake GitHub reads and a file database", () => {
  type Reads = ReturnType<typeof githubStartReads>;
  let dir: string;
  let url: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "nightly-start-"));
    url = `file:${join(dir, "fleet.db")}`;
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const ENV = {
    RUN_ID: "7",
    RUN_ATTEMPT: "1",
    RUN_STARTED_AT: "2026-12-27T02:17:00Z",
    RUN_HEAD_BRANCH: "main",
  };

  /** Fake GitHub reads that record what they were asked; the defaults dispatch at once. */
  function fakeReads(over: Partial<Reads> = {}) {
    const asked: Array<[string, unknown]> = [];
    const reads: Reads = {
      runStatus: async () => "completed",
      firstDispatchedSince: async (since) => {
        asked.push(["since", since]);
        return true;
      },
      conductStartedAt: async (id, attempt) => {
        asked.push(["conduct", [id, attempt]]);
        return null;
      },
      ...over,
    };
    return { reads, asked };
  }

  /** Runs recordStart with a clock that moves a minute per sleep, and returns what it printed. */
  async function run(
    env: Record<string, string>,
    reads: Reads,
    open: () => Promise<Db> = () => openDb({ url }),
  ): Promise<string> {
    const out: string[] = [];
    let now = 0;
    await recordStart(env, {
      reads,
      openDb: open,
      sleep: async () => {
        now += 60_000;
      },
      clock: () => now,
      out: (s) => out.push(s),
    });
    return out.join("");
  }

  it("'nothing' and 'unknown' never open the database", async () => {
    let opened = 0;
    const open = async () => {
      opened++;
      return openDb({ url });
    };
    const nothing = fakeReads({ firstDispatchedSince: async () => false });
    expect(await run(ENV, nothing.reads, open)).toBe("NIGHTLY_START nothing run=7\n");
    const unknown = fakeReads({
      firstDispatchedSince: async () => false,
      runStatus: async () => "in_progress",
    });
    expect(await run(ENV, unknown.reads, open)).toMatch(
      /^::warning::nightly start not recorded for run 7: no first nightly/,
    );
    expect(opened).toBe(0);
  });

  it("'started' writes the row and prints NIGHTLY_START", async () => {
    expect(await run(ENV, fakeReads().reads)).toBe(
      "NIGHTLY_START night=2026-12-25 started=2026-12-27T02:17:00.000Z run=7\n",
    );
    const db = await openDb({ url });
    try {
      expect(await readNightlyStart(db)).toEqual({
        night: "2026-12-25",
        startedAt: "2026-12-27T02:17:00.000Z",
      });
    } finally {
      await db.destroy();
    }
  });

  it("a failed open prints a warning and does not throw", async () => {
    const out = await run(ENV, fakeReads().reads, async () => {
      throw new Error("no database");
    });
    expect(out).toBe("::warning::nightly start not recorded for run 7: no database\n");
  });

  it("a failed write prints a warning and does not throw", async () => {
    const out = await run(ENV, fakeReads().reads, async () => {
      const db = await openDb({ url });
      await sql`DROP TABLE nightly_starts`.execute(db);
      return db;
    });
    expect(out).toMatch(/^::warning::nightly start not recorded for run 7: /);
  });

  it("a run on another branch does nothing: no read, no database, one line", async () => {
    let opened = 0;
    const f = fakeReads();
    const out = await run({ ...ENV, RUN_HEAD_BRANCH: "claude/x" }, f.reads, async () => {
      opened++;
      return openDb({ url });
    });
    expect(out).toBe("NIGHTLY_START not-main branch=claude/x\n");
    expect(f.asked).toEqual([]);
    expect(opened).toBe(0);
  });

  it("the conduct job's start is watched and recorded; RUN_STARTED_AT stands in when it is null or unreadable", async () => {
    const asked: unknown[] = [];
    const job = fakeReads({
      conductStartedAt: async (id, attempt) => {
        asked.push([id, attempt]);
        return "2026-12-27T02:40:00Z";
      },
    });
    expect(await run(ENV, job.reads)).toContain("started=2026-12-27T02:40:00.000Z");
    expect(job.asked).toContainEqual(["since", "2026-12-27T02:40:00Z"]);
    expect(asked).toEqual([[7, 1]]);
    const db = await openDb({ url });
    try {
      // The row is what the bar reads, so the printed line alone does not prove it.
      expect((await readNightlyStart(db))?.startedAt).toBe("2026-12-27T02:40:00.000Z");
    } finally {
      await db.destroy();
    }
    const fallbacks = [
      fakeReads({ conductStartedAt: async () => null }),
      fakeReads({
        conductStartedAt: async () => {
          throw new Error("502");
        },
      }),
    ];
    for (const f of fallbacks) {
      expect(await run(ENV, f.reads)).toContain("started=2026-12-27T02:17:00.000Z");
      expect(f.asked).toContainEqual(["since", "2026-12-27T02:17:00Z"]);
    }
  });
});

describe("isMainRun: only main's run is recorded", () => {
  it("is true for a run on main, and false for a branch or no branch", () => {
    expect(isMainRun({ RUN_HEAD_BRANCH: "main" })).toBe(true);
    expect(isMainRun({ RUN_HEAD_BRANCH: "claude/x" })).toBe(false);
    expect(isMainRun({})).toBe(false);
  });
});
