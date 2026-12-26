#!/usr/bin/env -S pnpm tsx
// #2087: record when tonight's fleet-nightly run really began, for the cockpit's nightly bar.
// Run by .github/workflows/fleet-nightly-start.yml on the conductor's `in_progress` event. Every
// decision is src/fleet-daily/start.ts's; this file is only the IO: the GitHub REST reads
// (GITHUB_TOKEN, `actions: read`) and the Turso connection (the nightly's TURSO_* secrets).
// It never fails the conductor: a run that was not recorded is a `::warning::`, and the bar then
// reads the cron, as it did before.
import { openDb, readDbConfig, type Db } from "../src/db/client.js";
import { recordNightlyStart, watchStart } from "../src/fleet-daily/start.js";
import { exitWhenSettled, isMain } from "./lib/cli.mjs";
import { DISPATCHER, NIGHTLIES } from "./nightly-conductor.mjs";

const API = "https://api.github.com";
const TIMEOUT_MS = 30_000;

type Fetch = typeof globalThis.fetch;

/** The two GitHub reads the watch makes, over one token and one repo. */
export function githubStartReads(
  fetch: Fetch,
  token: string,
  repo: string,
): {
  runStatus: (runId: number) => Promise<string>;
  firstDispatchedSince: (startedAt: string) => Promise<boolean>;
  /** When the conduct job of this attempt started, or null when it is absent or unparseable. */
  conductStartedAt: (runId: number, attempt: number) => Promise<string | null>;
} {
  const headers = {
    authorization: `Bearer ${token}`,
    accept: "application/vnd.github+json",
    "x-github-api-version": "2022-11-28",
  };
  const get = async (path: string): Promise<unknown> => {
    const res = await fetch(`${API}/repos/${repo}/${path}`, {
      headers,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`GET ${path}: ${res.status} ${(await res.text()).slice(0, 200)}`);
    return res.json();
  };
  return {
    async runStatus(runId) {
      const run = (await get(`actions/runs/${runId}`)) as { status?: string };
      return run.status ?? "unknown";
    },
    async firstDispatchedSince(startedAt) {
      // The first nightly the conductor dispatches, on main, since this run began. Only the
      // dispatcher's own dispatch counts: a person's manual run of the same workflow does not.
      const body = (await get(
        `actions/workflows/${NIGHTLIES[0]!.file}/runs?event=workflow_dispatch&branch=main&created=${encodeURIComponent(`>=${startedAt}`)}&per_page=20`,
      )) as { workflow_runs?: Array<{ actor?: { login?: string } }> };
      if (!Array.isArray(body.workflow_runs))
        throw new Error(`${NIGHTLIES[0]!.file} runs listing had no workflow_runs`);
      return body.workflow_runs.some((r) => r.actor?.login === DISPATCHER);
    },
    async conductStartedAt(runId, attempt) {
      // The run's own start is when it was queued, which can be hours before its conduct job
      // ran. A re-run is a new attempt with its own jobs, so the attempt is part of the path.
      const body = (await get(`actions/runs/${runId}/attempts/${attempt}/jobs?per_page=10`)) as {
        jobs?: Array<{ name?: string; started_at?: string }>;
      };
      const started = body.jobs?.find((j) => j.name === "conduct")?.started_at;
      return started !== undefined && Number.isFinite(Date.parse(started)) ? started : null;
    },
  };
}

function need(env: NodeJS.ProcessEnv, name: string): string {
  const v = env[name];
  if (!v) throw new Error(`${name} must be set`);
  return v;
}

/** Only main's nightly is the record the bar reads; a run on another branch writes nothing. */
export function isMainRun(env: NodeJS.ProcessEnv): boolean {
  return (env.RUN_HEAD_BRANCH ?? "") === "main";
}

/** What recordStart reads from outside: GitHub, the database, the clock, and the step's output. */
export type StartDeps = {
  reads: ReturnType<typeof githubStartReads>;
  openDb: () => Promise<Db>;
  sleep: (ms: number) => Promise<void>;
  clock: () => number;
  out: (line: string) => void;
};

/**
 * Decide one run's start and record it. Every decision is watchStart's or recordNightlyStart's;
 * this orders them, so the branches are testable without GitHub or Turso.
 */
export async function recordStart(env: NodeJS.ProcessEnv, deps: StartDeps): Promise<void> {
  const { reads, out } = deps;
  if (!isMainRun(env)) {
    out(`NIGHTLY_START not-main branch=${env.RUN_HEAD_BRANCH ?? ""}\n`);
    return;
  }
  const runId = Number(need(env, "RUN_ID"));
  const attempt = Number(need(env, "RUN_ATTEMPT"));
  const runStartedAt = need(env, "RUN_STARTED_AT");
  // A run queued behind another began when its conduct job started, not when it was queued, so
  // the job's start is preferred. A failed read falls back to the run's own start.
  let startedAt = runStartedAt;
  try {
    startedAt = (await reads.conductStartedAt(runId, attempt)) ?? runStartedAt;
  } catch {
    // The run's own start stands in.
  }
  const result = await watchStart({
    startedAt,
    runStatus: () => reads.runStatus(runId),
    firstDispatchedSince: reads.firstDispatchedSince,
    sleep: deps.sleep,
    clock: deps.clock,
  });
  if (result === "nothing") {
    out(`NIGHTLY_START nothing run=${runId}\n`);
    return;
  }
  if (result === "unknown") {
    out(
      `::warning::nightly start not recorded for run ${runId}: no first nightly was seen in ten minutes; the bar falls back to the cron\n`,
    );
    return;
  }
  try {
    const db = await deps.openDb();
    try {
      const night = await recordNightlyStart(db, { startedAt, runId });
      out(
        `NIGHTLY_START night=${night} started=${new Date(Date.parse(startedAt)).toISOString()} run=${runId}\n`,
      );
    } finally {
      await db.destroy();
    }
  } catch (e) {
    out(
      `::warning::nightly start not recorded for run ${runId}: ${e instanceof Error ? e.message : String(e)}\n`,
    );
  }
}

async function main(): Promise<void> {
  await recordStart(process.env, {
    reads: githubStartReads(
      globalThis.fetch,
      need(process.env, "GITHUB_TOKEN"),
      need(process.env, "GITHUB_REPOSITORY"),
    ),
    openDb: () => openDb(readDbConfig()),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    clock: () => Date.now(),
    out: (line) => process.stdout.write(line),
  });
}

if (isMain(import.meta.url)) {
  // The outcome is process.exitCode; see exitWhenSettled for why the exit waits (#2100).
  exitWhenSettled(main(), {
    fallbackMs: 10_000,
    onError: (e) => process.stderr.write(`nightly-start: ${(e as Error)?.stack ?? String(e)}\n`),
  });
}
