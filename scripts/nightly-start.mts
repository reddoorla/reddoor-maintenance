#!/usr/bin/env -S pnpm tsx
// #2087: record when tonight's fleet-nightly run really began, for the cockpit's nightly bar.
// Run by .github/workflows/fleet-nightly-start.yml on the conductor's `in_progress` event. Every
// decision is src/fleet-daily/start.ts's; this file is only the IO: the GitHub REST reads
// (GITHUB_TOKEN, `actions: read`) and the Turso connection (the nightly's TURSO_* secrets).
// It never fails the conductor: a run that was not recorded is a `::warning::`, and the bar then
// reads the cron, as it did before.
import { openDb, readDbConfig } from "../src/db/client.js";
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
  };
}

function need(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} must be set`);
  return v;
}

/** Only main's nightly is the record the bar reads; a run on another branch writes nothing. */
export function isMainRun(env: NodeJS.ProcessEnv): boolean {
  return (env.RUN_HEAD_BRANCH ?? "") === "main";
}

async function main(): Promise<void> {
  if (!isMainRun(process.env)) {
    process.stdout.write(`NIGHTLY_START not-main branch=${process.env.RUN_HEAD_BRANCH ?? ""}\n`);
    return;
  }
  const runId = Number(need("RUN_ID"));
  const startedAt = need("RUN_STARTED_AT");
  const reads = githubStartReads(globalThis.fetch, need("GITHUB_TOKEN"), need("GITHUB_REPOSITORY"));
  const result = await watchStart({
    startedAt,
    runStatus: () => reads.runStatus(runId),
    firstDispatchedSince: reads.firstDispatchedSince,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    clock: () => Date.now(),
  });
  if (result === "nothing") {
    process.stdout.write(`NIGHTLY_START nothing run=${runId}\n`);
    return;
  }
  if (result === "unknown") {
    process.stdout.write(
      `::warning::nightly start not recorded for run ${runId}: no first nightly was seen in ten minutes; the bar falls back to the cron\n`,
    );
    return;
  }
  try {
    const db = await openDb(readDbConfig());
    try {
      const night = await recordNightlyStart(db, { startedAt, runId });
      process.stdout.write(
        `NIGHTLY_START night=${night} started=${new Date(Date.parse(startedAt)).toISOString()} run=${runId}\n`,
      );
    } finally {
      await db.destroy();
    }
  } catch (e) {
    process.stdout.write(
      `::warning::nightly start not recorded for run ${runId}: ${e instanceof Error ? e.message : String(e)}\n`,
    );
  }
}

if (isMain(import.meta.url)) {
  // The outcome is process.exitCode; see exitWhenSettled for why the exit waits (#2100).
  exitWhenSettled(main(), {
    fallbackMs: 10_000,
    onError: (e) => process.stderr.write(`nightly-start: ${(e as Error)?.stack ?? String(e)}\n`),
  });
}
