/**
 * P1-78a: one `fleet_daily` write, for one completed `fleet-nightly` conductor
 * run. `scripts/fleet-daily.mts` supplies the real GitHub and Turso; tests supply
 * fixtures. What the conductor's log says decides everything:
 *
 * - nothing dispatched and nothing failed (the night's 12-second second run):
 *   write nothing;
 * - every nightly planned: write the night's row, replacing a re-run's;
 * - an `--only` run: merge its steps into the night its own clock names (`nightOf`),
 *   or write nothing when that night has no row.
 */
import type { Db } from "../db/client.js";
import type { CockpitModel } from "../dashboard/fleet-cockpit.js";
import type { LatestDeps } from "../alerts/production-signals.js";
import {
  addCounts,
  ageDeps,
  classifyRun,
  explainCoverage,
  explainUnread,
  fillRunning,
  fullNightSteps,
  LADDER_VERSION,
  mergeOnlySteps,
  mergeTarget,
  nightOf,
  parseConductorLog,
  previousRow,
  runningRunIds,
  runningTotal,
  skippedCount,
  type ConductorLog,
  type StoredRow,
} from "./core.js";
import {
  latestDepsFrom,
  measure,
  readCoverage,
  readDepsReadings,
  readEventsSince,
  readLeads,
  readRecentRows,
  readRow,
  readReportsSent,
  readScreenouts,
  upsertRow,
} from "./read.js";
import type { ConductorRun, FleetDailyCounts, Measured, TrafficCounts } from "./types.js";

export type GitHubReads = {
  /** The conductor job's log text, for this attempt. */
  conductorLog: (runId: number, attempt: number) => Promise<string>;
  /** A run's conclusion, or null while it is still going. */
  runConclusion: (runId: number) => Promise<string | null>;
  /** First-parent merges on `main` after `sinceIso`, up to `untilIso`. */
  mergesSince: (sinceIso: string, untilIso: string) => Promise<number>;
};

export type WriteInputs = {
  db: Db;
  github: GitHubReads;
  run: ConductorRun & { headBranch: string };
  /** The conductor's NIGHTLIES, in order. */
  planned: readonly string[];
  /** The cockpit model as of now, given tonight's dependency readings (undefined when
   *  tonight has none, so the cockpit reads the stored ones); a throw is a null block. */
  cockpit: (deps?: LatestDeps) => Promise<CockpitModel>;
  /** The nightly GA4 and Search Console reads (P1-87, PR 6); a throw is a null block. */
  traffic?: () => Promise<TrafficCounts>;
  now: Date;
  log?: (line: string) => void;
};

export type WriteOutcome =
  | { action: "none"; why: string }
  | { action: "wrote"; night: string }
  | { action: "merged"; night: string };

/** Count the cockpit's own verdicts: sites per tier, open items by key prefix. */
export function cockpitCounts(model: CockpitModel): {
  sites: NonNullable<FleetDailyCounts["sites"]["value"]>;
  signals: Record<string, number>;
} {
  const tiers: Record<string, number> = {};
  const signals: Record<string, number> = {};
  for (const c of model.cards) {
    tiers[c.tier] = (tiers[c.tier] ?? 0) + 1;
    for (const it of c.items) {
      const k = it.key.split(":")[0]!;
      signals[k] = (signals[k] ?? 0) + 1;
    }
  }
  for (const it of model.cardless ?? []) {
    const k = it.key.split(":")[0]!;
    signals[k] = (signals[k] ?? 0) + 1;
  }
  return {
    sites: {
      cards: model.cards.length,
      tiers,
      preLaunch: model.summary.preLaunch,
      setup: model.cards.filter((c) => (c.setup ?? []).length > 0).length,
    },
    signals,
  };
}

const THIRTY_DAYS_MS = 30 * 24 * 3600_000;

/** Merge a run's dispatched steps into an existing night. When that night is the
 *  newest, what the merged steps stamped is re-read, counting any stamp since its own
 *  full run began: the coverage, and the package lists when the deps audit ran. A
 *  site whose re-read failed keeps the night's reading, and a read that fails
 *  outright keeps the night's block: a merge never trades a stored value for a null.
 *  An older night takes the steps only: a later night's stamps are not its own. */
async function mergeInto(
  i: WriteInputs,
  rows: readonly StoredRow[],
  target: StoredRow,
  log: ConductorLog,
  say: (line: string) => void,
): Promise<WriteOutcome> {
  const newest = !rows.some((r) => r.night > target.night);
  const run = { id: i.run.id, startedAt: i.run.startedAt };
  let counts = mergeOnlySteps(target.counts, log, run, newest);
  // A merge that lands no step changes nothing, so it writes nothing and reports nothing:
  // the workflow's close step must not read a green run that changed nothing as a row.
  if (counts.merges[counts.merges.length - 1]!.steps.length === 0)
    return {
      action: "none",
      why: `run ${i.run.id} dispatched no step that changes night ${target.night}`,
    };
  const since = target.counts.run.startedAt;
  const keep = <T>(fresh: Measured<T>, stored: Measured<T>): Measured<T> =>
    fresh.value === null ? stored : fresh;
  if (!newest) {
    await upsertRow(i.db, { ...target, counts });
    say(`FLEET_DAILY merged run=${i.run.id} steps into older night=${target.night}`);
    return { action: "merged", night: target.night };
  }
  const steps = counts.steps;
  const stored = target.counts.coverage.value ?? {};
  counts = {
    ...counts,
    coverage: keep(
      await measure("coverage", async () => {
        const fresh = explainCoverage(await readCoverage(i.db, since), steps);
        return Object.fromEntries(
          Object.entries(fresh).map(([col, m]) => [col, keep(m, stored[col] ?? m)]),
        );
      }),
      target.counts.coverage,
    ),
  };
  if (log.steps["fleet-security.yml"]?.outcome === "completed") {
    const prevDeps = runningTotal(rows, target.night, (c) => c.deps).base;
    counts = {
      ...counts,
      deps: keep(
        await measure("deps", async () =>
          ageDeps(await readDepsReadings(i.db), prevDeps?.sites ?? null, target.night, since),
        ),
        target.counts.deps,
      ),
    };
  }
  await upsertRow(i.db, { ...target, counts });
  say(`FLEET_DAILY merged run=${i.run.id} into night=${target.night}`);
  return { action: "merged", night: target.night };
}

export async function writeFleetDaily(i: WriteInputs): Promise<WriteOutcome> {
  const say = i.log ?? (() => {});
  if (i.run.headBranch !== "main")
    return { action: "none", why: `conductor ran on ${i.run.headBranch}, not main` };
  const text = await i.github.conductorLog(i.run.id, i.run.attempt);
  const log = parseConductorLog(text);
  const kind = classifyRun(log, i.planned.length);
  if (kind.kind === "unreadable")
    throw new Error(
      `run ${i.run.id}: no NIGHTLY_CONDUCTOR_SUMMARY line in the conductor's log, so what it dispatched is unknown`,
    );
  if (kind.kind === "skip")
    return { action: "none", why: "the conductor dispatched nothing (the guard's skip run)" };

  const rows = await readRecentRows(i.db);
  const nowIso = i.now.toISOString();

  // A full plan over a night already written merges what it ran, never replaces it,
  // when its guard skipped any step (the 12:19am fallback dispatching a step the
  // clock's dispatch failed on, or "Re-run failed jobs"), or when a later night exists
  // ("Re-run all jobs" days later): replacing would re-count windows the later rows
  // already hold, and stamp the old night with a later night's state.
  if (kind.kind === "full") {
    const night = nightOf(i.run.createdAt);
    const skipped = skippedCount(log);
    // Read directly: a night older than the recent rows is still the same night.
    const same = await readRow(i.db, night);
    const later = rows.some((r) => r.night > night);
    // A run cut before its summary cannot say what it skipped, so a night that has a row is
    // always merged into, never replaced by the cut run's nulls.
    if (same && (skipped > 0 || later || log.summary === null))
      return mergeInto(i, rows, same, log, say);
    // No row, and a later night is already written (a failed write re-run days on):
    // every window, stamp and list now belongs to later nights, so nothing written now
    // could be this night's. The night stays a gap, which trends read as missing.
    if (!same && later)
      return {
        action: "none",
        why: `night ${night} has no row and a later night is already written; its counts cannot be read now`,
      };
  }

  if (kind.kind === "only") {
    const target = mergeTarget(rows, i.run.createdAt);
    if (!target)
      return {
        action: "none",
        why: `--only run ${i.run.id}: night ${nightOf(i.run.createdAt)} has no row, so there is no full run to merge into`,
      };
    return mergeInto(i, rows, target, log, say);
  }

  const night = nightOf(i.run.createdAt);
  const prev = previousRow(rows, night);

  // The previous night's `running` steps: fill in what GitHub now knows.
  if (prev) {
    const concluded = new Map<number, string>();
    for (const id of runningRunIds(prev.counts)) {
      try {
        const c = await i.github.runConclusion(id);
        if (c !== null) concluded.set(id, c);
      } catch (e) {
        say(`FLEET_DAILY could not read run ${id}: ${(e as Error).message}`);
      }
    }
    if (concluded.size > 0) {
      await upsertRow(i.db, { ...prev, counts: fillRunning(prev.counts, concluded) });
      say(`FLEET_DAILY filled ${concluded.size} conclusion(s) on night=${prev.night}`);
    }
  }

  // Tonight's dependency reading, measured before the cockpit so the cockpit counts the
  // night's own readings: what tomorrow's `readLatestDeps` will read back from this row.
  const depsBlock = await measure("deps", async () =>
    explainUnread(
      ageDeps(
        await readDepsReadings(i.db),
        runningTotal(rows, night, (c) => c.deps).base?.sites ?? null,
        night,
        i.run.startedAt,
      ),
      log.steps["fleet-security.yml"],
    ),
  );
  const tonightDeps =
    depsBlock.value === null
      ? undefined
      : (latestDepsFrom([{ night, counts: { deps: depsBlock } }, ...rows]) ?? undefined);
  const model = await measure("cockpit", () => i.cockpit(tonightDeps));
  const fromModel = model.value === null ? null : cockpitCounts(model.value);
  const nullBlock = { value: null, reason: model.reason ?? "" } as const;

  const events = await (async (): Promise<Measured<Record<string, number>>> => {
    const { base, sinceIso } = runningTotal(rows, night, (c) => c.events);
    return measure("fleet_events", async () =>
      addCounts(base, await readEventsSince(i.db, sinceIso, nowIso)),
    );
  })();

  const prsMerged = await (async (): Promise<Measured<number>> => {
    const { base, sinceIso } = runningTotal(rows, night, (c) => c.prsMerged);
    const since = sinceIso ?? new Date(i.now.getTime() - THIRTY_DAYS_MS).toISOString();
    return measure(
      "GitHub merges",
      async () => (base ?? 0) + (await i.github.mergesSince(since, nowIso)),
    );
  })();

  const counts: FleetDailyCounts = {
    schema: 1,
    ladderVersion: LADDER_VERSION,
    run: {
      id: i.run.id,
      attempt: i.run.attempt,
      event: i.run.event,
      createdAt: i.run.createdAt,
      startedAt: i.run.startedAt,
      conclusion: i.run.conclusion,
    },
    steps: fullNightSteps(log, i.planned),
    merges: [],
    sites: fromModel ? { value: fromModel.sites } : nullBlock,
    signals: fromModel ? { value: fromModel.signals } : nullBlock,
    coverage: await measure("coverage", async () =>
      explainCoverage(await readCoverage(i.db, i.run.startedAt), fullNightSteps(log, i.planned)),
    ),
    deps: depsBlock,
    leads: await measure("leads", () => readLeads(i.db)),
    screenouts: await measure("screenouts", () => readScreenouts(i.db)),
    reportsSent: await measure("reports", () => readReportsSent(i.db)),
    events,
    prsMerged,
    traffic: await measure("traffic", () =>
      i.traffic ? i.traffic() : Promise.reject(new Error("no traffic reader")),
    ),
  };
  const row: StoredRow = { night, counts, writtenAt: nowIso };
  await upsertRow(i.db, row);
  say(`FLEET_DAILY wrote night=${night} run=${i.run.id}`);
  return { action: "wrote", night };
}
