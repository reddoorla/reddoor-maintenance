/**
 * #2087: the nightly run's real start. The clock fires at 06:07Z, but on a night it misses,
 * GitHub's fallback starts the run hours later (7h22m on 2026-12-16), so the bar reads the start from a row
 * `.github/workflows/fleet-nightly-start.yml` records (`nightly_starts`). This file holds the
 * decisions: which night a start belongs to, and whether a run dispatched its first nightly.
 * The IO (GitHub, Turso) is `scripts/nightly-start.mts`.
 */
import { sql } from "kysely";
import type { Db } from "../db/client.js";
import { nightOf } from "./core.js";

/** How long the watch looks for the first nightly before it gives up with "unknown". */
export const WATCH_MINUTES = 10;
/** The gap between looks. */
export const POLL_SECONDS = 30;

export type NightlyStart = { night: string; startedAt: string };

/**
 * Record a run's start under the night it belongs to. An older start never replaces a newer
 * one for the same night: a re-run that began earlier cannot move the start the bar shows.
 * Throws when `startedAt` is not a time, so a bad value is never filed under no night.
 */
export async function recordNightlyStart(
  db: Db,
  s: { startedAt: string; runId: number },
): Promise<string> {
  const night = nightOf(s.startedAt);
  const startedAt = new Date(Date.parse(s.startedAt)).toISOString();
  await sql`INSERT INTO nightly_starts (night, started_at, run_id) VALUES (${night}, ${startedAt}, ${s.runId})
    ON CONFLICT (night) DO UPDATE SET started_at = excluded.started_at, run_id = excluded.run_id
    WHERE excluded.started_at >= nightly_starts.started_at`.execute(db);
  return night;
}

/** The newest night's start, or null when none is recorded or its time does not parse. */
export async function readNightlyStart(db: Db): Promise<NightlyStart | null> {
  const row = await db
    .selectFrom("nightly_starts")
    .select(["night", "started_at"])
    .orderBy("night", "desc")
    .limit(1)
    .executeTakeFirst();
  if (!row || !Number.isFinite(Date.parse(row.started_at))) return null;
  return { night: row.night, startedAt: row.started_at };
}

export type WatchDeps = {
  /** When the run began: its conduct job's start, or the run's own when that is not known. */
  startedAt: string;
  /** The run's status: "completed" once it has ended. */
  runStatus: () => Promise<string>;
  /** Whether the first nightly was dispatched on main since `startedAt`. */
  firstDispatchedSince: (startedAt: string) => Promise<boolean>;
  sleep: (ms: number) => Promise<void>;
  /** Epoch milliseconds. */
  clock: () => number;
};

export type WatchResult = "started" | "nothing" | "unknown";

/** A read that failed reads as null: the poll is not decided by it, and the next poll retries. */
async function attempt<T>(read: () => Promise<T>): Promise<T | null> {
  try {
    return await read();
  } catch {
    return null;
  }
}

/**
 * Poll until the run's first nightly is known. "started": it was dispatched since the run
 * began. "nothing": the run completed with no such dispatch (the guard's skip run). "unknown":
 * still undecided after WATCH_MINUTES. A poll that sees the run completed checks for the
 * dispatch once more before it says "nothing", since the dispatch may land on that look.
 */
export async function watchStart(deps: WatchDeps): Promise<WatchResult> {
  const until = deps.clock() + WATCH_MINUTES * 60_000;
  for (;;) {
    const first = await attempt(() => deps.firstDispatchedSince(deps.startedAt));
    if (first === true) return "started";
    const status = await attempt(() => deps.runStatus());
    if (status === "completed" && first !== null) {
      const again = await attempt(() => deps.firstDispatchedSince(deps.startedAt));
      if (again === true) return "started";
      if (again === false) return "nothing";
    }
    if (deps.clock() >= until) return "unknown";
    await deps.sleep(POLL_SECONDS * 1000);
  }
}
