#!/usr/bin/env -S pnpm tsx
// P1-78a: write tonight's `fleet_daily` row. Run by .github/workflows/fleet-daily.yml on
// `workflow_run` of fleet-nightly; every decision is src/fleet-daily/write.ts's. This file
// is only the IO: the GitHub REST reads (GITHUB_TOKEN, `actions: read` and `contents: read`)
// and the Turso connection (the nightly steps' existing TURSO_* secrets).
import { appendFileSync } from "node:fs";
import { openDb, readDbConfig } from "../src/db/client.js";
import { listSites } from "../src/db/fleet-state.js";
import { readTraffic } from "../src/fleet-daily/traffic.js";
import { trafficNight, trafficReaders, trafficSites } from "../src/fleet-daily/traffic-wiring.js";
import { writeFleetDaily, type GitHubReads, type WriteOutcome } from "../src/fleet-daily/write.js";
import { readGaConfig } from "../src/reports/ga/config.js";
import { loadCredentialsIntoEnv } from "../src/util/credentials.js";
import { exitWhenSettled, isMain } from "./lib/cli.mjs";
import { NIGHTLIES } from "./nightly-conductor.mjs";
import { nightCockpit } from "./pm-cockpit.mjs";

const API = "https://api.github.com";
const TIMEOUT_MS = 30_000;

type Fetch = typeof globalThis.fetch;

export function githubReads(fetch: Fetch, token: string, repo: string): GitHubReads {
  const headers = {
    authorization: `Bearer ${token}`,
    accept: "application/vnd.github+json",
    "x-github-api-version": "2022-11-28",
  };
  const get = async (path: string): Promise<Response> => {
    const res = await fetch(`${API}/repos/${repo}/${path}`, {
      headers,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`GET ${path}: ${res.status} ${(await res.text()).slice(0, 200)}`);
    return res;
  };
  return {
    async conductorLog(runId, attempt) {
      // This attempt's jobs: the bare listing returns the latest attempt's, which after a
      // re-run is not the one this write is for.
      const jobs = (await (
        await get(`actions/runs/${runId}/attempts/${attempt}/jobs?per_page=10`)
      ).json()) as {
        jobs?: Array<{ id: number; name: string }>;
      };
      const job = jobs.jobs?.find((j) => j.name === "conduct") ?? jobs.jobs?.[0];
      if (!job) throw new Error(`run ${runId} has no jobs`);
      return (await get(`actions/jobs/${job.id}/logs`)).text();
    },
    async runConclusion(runId) {
      const run = (await (await get(`actions/runs/${runId}`)).json()) as {
        status?: string;
        conclusion?: string | null;
      };
      return run.status === "completed" ? (run.conclusion ?? "unknown") : null;
    },
    async mergesSince(sinceIso, untilIso) {
      // First-parent walk from main's head, which is the first commit listed only without an
      // until: a commit after the cut-off is walked past, not counted. A squash merge is one
      // first-parent commit, and a merge commit's second parent brings commits that are not
      // merges of their own.
      const bySha = new Map<string, FirstParentCommit>();
      let head: string | null = null;
      for (let page = 1; page <= 10; page++) {
        const list = (await (
          await get(
            `commits?sha=main&since=${encodeURIComponent(sinceIso)}&per_page=100&page=${page}`,
          )
        ).json()) as Array<{
          sha: string;
          parents: Array<{ sha: string }>;
          commit: { message: string; committer: { date: string } };
          committer: { login: string } | null;
        }>;
        if (!Array.isArray(list)) throw new Error("commits listing was not an array");
        if (list.length === 0) break;
        head ??= list[0]!.sha;
        for (const c of list)
          bySha.set(c.sha, {
            parents: c.parents.map((p) => p.sha),
            message: c.commit.message,
            committer: c.committer?.login ?? null,
            committedAt: c.commit.committer.date,
          });
        if (list.length < 100) break;
        if (page === 10) throw new Error("more than 1000 commits since the last row");
      }
      return countFirstParentMerges(head, bySha, untilIso);
    },
  };
}

export type FirstParentCommit = {
  parents: string[];
  message: string;
  /** The committer's login: GitHub's `web-flow` made a squash or a merge button commit. */
  committer: string | null;
  committedAt: string;
};

/** Walk first parents from `head` through the commits fetched, counting the ones a PR
 *  landed up to `untilIso`: a squash `… (#123)` or a `Merge pull request #123`, each only
 *  when GitHub's web-flow committed it. A direct push, or a merge a person made, is not one. */
export function countFirstParentMerges(
  head: string | null,
  bySha: ReadonlyMap<string, FirstParentCommit>,
  untilIso: string,
): number {
  const until = Date.parse(untilIso);
  let n = 0;
  let at = head;
  const seen = new Set<string>();
  while (at !== null && bySha.has(at) && !seen.has(at)) {
    seen.add(at);
    const c = bySha.get(at)!;
    const subject = c.message.split("\n")[0] ?? "";
    const squash = c.committer === "web-flow" && /\(#\d+\)\s*$/.test(subject);
    const merge = c.committer === "web-flow" && /^Merge pull request #\d+/.test(subject);
    if ((squash || merge) && Date.parse(c.committedAt) <= until) n++;
    at = c.parents[0] ?? null;
  }
  return n;
}

/** The step output the row-failure issue's close step reads (#1769 item 5): `wrote=yes`
 *  only when a row was written or merged, so a green run that wrote nothing on purpose
 *  does not close the issue. */
export function rowOutputLine(out: WriteOutcome): string {
  return `wrote=${out.action === "none" ? "no" : "yes"}\n`;
}

/** Append the row output to the step's output file, when the workflow gave one. */
export function appendRowOutput(file: string | undefined, out: WriteOutcome): void {
  if (file) appendFileSync(file, rowOutputLine(out));
}

function need(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} must be set`);
  return v;
}

async function main(): Promise<void> {
  loadCredentialsIntoEnv();
  const repo = need("GITHUB_REPOSITORY");
  const github = githubReads(globalThis.fetch, need("GITHUB_TOKEN"), repo);
  const db = await openDb(readDbConfig());
  try {
    const now = new Date();
    const out = await writeFleetDaily({
      db,
      github,
      run: {
        id: Number(need("RUN_ID")),
        attempt: Number(process.env.RUN_ATTEMPT ?? "1"),
        event: process.env.RUN_EVENT ?? "",
        createdAt: need("RUN_CREATED_AT"),
        startedAt: need("RUN_STARTED_AT"),
        conclusion: process.env.RUN_CONCLUSION || null,
        headBranch: need("RUN_HEAD_BRANCH"),
      },
      planned: NIGHTLIES.map((n) => n.file),
      cockpit: async () => {
        // P1-78c: the same assembly pm-cockpit uses, so the dependency readings (the
        // newest stored night's; tonight's row is still being written) are not dropped.
        return nightCockpit(db, now);
      },
      // P1-87 PR 6: the same night the writer keys the row by.
      traffic: async () =>
        readTraffic(
          trafficSites(await listSites(db)),
          trafficNight(process.env),
          trafficReaders(readGaConfig()),
        ),
      now,
      log: (l) => process.stdout.write(`${l}\n`),
    });
    appendRowOutput(process.env.GITHUB_OUTPUT, out);
    process.stdout.write(
      `FLEET_DAILY_RESULT action=${out.action} ${"night" in out ? `night=${out.night}` : `why=${JSON.stringify(out.why)}`}\n`,
    );
  } finally {
    await db.destroy();
  }
}

if (isMain(import.meta.url)) {
  // The outcome is process.exitCode; see exitWhenSettled for why the exit waits (#2100).
  exitWhenSettled(main(), {
    fallbackMs: 10_000,
    onError: (e) => process.stderr.write(`fleet-daily: ${(e as Error)?.stack ?? String(e)}\n`),
  });
}
