/**
 * P1-78a: the nightly `fleet_daily` writer (workspace
 * briefs/2026-10-26-p1-78a-fleet-daily.md). Every decision is driven here through
 * `writeFleetDaily` over an in-memory Turso with the real migrations, a fixture
 * conductor log, and a fake GitHub, so each of the brief's mutations has a test
 * that turns red.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { createClient, type Client } from "@libsql/client";
import { runMigrations } from "../../src/db/migrate.js";
import { kyselyOverClient, type Db } from "../../src/db/client.js";
import { writeFleetDaily, type GitHubReads } from "../../src/fleet-daily/write.js";
import { nightOf, parseConductorLog, ageDeps } from "../../src/fleet-daily/core.js";
import { readRecentRows, upsertRow } from "../../src/fleet-daily/read.js";
import type { FleetDailyCounts, StepResult, TrafficCounts } from "../../src/fleet-daily/types.js";
import type { CockpitModel } from "../../src/dashboard/fleet-cockpit.js";
import {
  appendRowOutput,
  countFirstParentMerges,
  githubReads,
  rowOutputLine,
} from "../../scripts/fleet-daily.mjs";
import { skippedCount } from "../../src/fleet-daily/core.js";
import { readFileSync, mkdtempSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLOCK_UTC, nightStart } from "../../scripts/nightly-conductor.mjs";
import { nightCockpit } from "../../scripts/pm-cockpit.mjs";

const PLANNED = [
  "fleet-db-backup.yml",
  "fleet-prismic-drift.yml",
  "fleet-prismic-sync.yml",
  "fleet-security.yml",
  "fleet-lighthouse.yml",
  "fleet-smoke.yml",
  "fleet-form-e2e.yml",
  "daily-reports.yml",
];

const ts = "2026-10-26T06:07:12.0000000Z ";

/** A conductor log as GitHub serves it: timestamp-prefixed lines. */
function logOf(lines: string[], summary: string): string {
  return [
    `${ts}##[group]Run node scripts/nightly-conductor.mjs --ref main`,
    ...lines.map((l) => ts + l),
    ts + summary,
  ].join("\n");
}

/** Tonight's full run: every step completed, but a dispatch failed and one ran long. */
const FULL_LOG = logOf(
  [
    "NIGHTLY fleet-db-backup.yml dispatched run=101 at=2026-10-26T06:07:13Z",
    "NIGHTLY fleet-db-backup.yml run=101 conclusion=success minutes=3.1",
    "NIGHTLY fleet-prismic-drift.yml dispatch=failed error=POST actions/workflows/fleet-prismic-drift.yml/dispatches: 500 boom",
    "NIGHTLY fleet-prismic-sync.yml dispatched run=103 at=2026-10-26T06:12:00Z",
    "NIGHTLY fleet-prismic-sync.yml run=103 conclusion=success minutes=2",
    "NIGHTLY fleet-security.yml dispatched run=104 at=2026-10-26T06:15:00Z",
    "NIGHTLY fleet-security.yml run=104 conclusion=success minutes=20",
    "NIGHTLY fleet-lighthouse.yml dispatched run=105 at=2026-10-26T06:35:00Z",
    "NIGHTLY fleet-lighthouse.yml run=105 still in_progress after 50 min; moving on, it files its own issue if it fails",
    "NIGHTLY fleet-smoke.yml dispatched run=106 at=2026-10-26T07:25:00Z",
    "NIGHTLY fleet-smoke.yml run=106 conclusion=failure minutes=30",
    "NIGHTLY fleet-form-e2e.yml dispatched run=107 at=2026-10-26T07:55:00Z",
    "NIGHTLY fleet-form-e2e.yml run=107 conclusion=success minutes=5",
    "NIGHTLY daily-reports.yml dispatched run=108 at=2026-10-26T08:00:00Z",
    "NIGHTLY daily-reports.yml run=108 conclusion=success minutes=4",
  ],
  "NIGHTLY_CONDUCTOR_SUMMARY dispatched=7 completed=6 wait_exceeded=1 skipped=0 dispatch_failed=1 total=8",
);

/** The night's second run, 12 seconds long: every step skipped by the guard. */
const SKIP_LOG = logOf(
  PLANNED.map(
    (f, i) =>
      `NIGHTLY ${f} skipped: run ${101 + i} (created 2026-10-26T06:07:13Z) was dispatched by the conductor this night (since 2026-10-26T06:07:00Z)`,
  ),
  "NIGHTLY_CONDUCTOR_SUMMARY dispatched=0 completed=0 wait_exceeded=0 skipped=8 dispatch_failed=0 total=8",
);

/** The operator re-running fleet-smoke by hand at 9:51am PT. */
const ONLY_SMOKE_LOG = logOf(
  [
    "NIGHTLY fleet-smoke.yml dispatched run=201 at=2026-10-26T16:51:10Z",
    "NIGHTLY fleet-smoke.yml run=201 conclusion=success minutes=28",
  ],
  "NIGHTLY_CONDUCTOR_SUMMARY dispatched=1 completed=1 wait_exceeded=0 skipped=0 dispatch_failed=0 total=1",
);

const ONLY_SECURITY_LOG = logOf(
  [
    "NIGHTLY fleet-security.yml dispatched run=301 at=2026-10-26T17:00:10Z",
    "NIGHTLY fleet-security.yml run=301 conclusion=success minutes=20",
  ],
  "NIGHTLY_CONDUCTOR_SUMMARY dispatched=1 completed=1 wait_exceeded=0 skipped=0 dispatch_failed=0 total=1",
);

/** 11:07pm PT on Sun 10-25 (PDT, UTC-7). */
const NIGHT_RUN = {
  id: 9001,
  attempt: 1,
  event: "workflow_dispatch",
  createdAt: "2026-10-26T06:07:05Z",
  startedAt: "2026-10-26T06:07:10Z",
  conclusion: "failure",
  headBranch: "main",
};

let client: Client;
let db: Db;

beforeEach(async () => {
  client = createClient({ url: ":memory:" });
  await runMigrations(client);
  db = await kyselyOverClient(client);
  await seed();
});

async function exec(sql: string, args: Array<string | number | null> = []): Promise<void> {
  await client.execute({ sql, args });
}

async function seed(): Promise<void> {
  await exec(
    "INSERT INTO sites (id, slug, name, status) VALUES ('recA','a','Alpha','maintained'), ('recB','b','Beta','maintained'), ('recC','c','Gamma','building')",
  );
  // Alpha read tonight; Beta's stamp is from two nights ago (no reading tonight).
  await exec(
    "INSERT INTO site_health (site_id, deps_behind_packages, deps_behind_packages_at, security_audit_at, last_smoke_at) VALUES (?,?,?,?,?), (?,?,?,?,?), ('recC', NULL, NULL, '2026-10-26T06:31:00.000Z', NULL)",
    [
      "recA",
      JSON.stringify(["vite@5", "kit@2"]),
      "2026-10-26T06:30:00.000Z",
      "2026-10-26T06:30:00.000Z",
      "2026-10-26T07:40:00.000Z",
      "recB",
      JSON.stringify(["old@1"]),
      "2026-10-24T06:30:00.000Z",
      "2026-10-24T06:30:00.000Z",
      null,
    ],
  );
  const sub = (id: string, status: string, notify: string) =>
    exec(
      "INSERT INTO submissions (id, site_id, form_type, name, email, status, notify_status) VALUES (?, 'recA', 'contact', 'n', 'e', ?, ?)",
      [id, status, notify],
    );
  await sub("s1", "new", "sent");
  await sub("s2", "read", "sent");
  await sub("s3", "archived", "skipped");
  await sub("s4", "spam_auto", "skipped");
  await sub("s5", "spam", "sent");
  await sub("s6", "new", "failed");
  // The legacy marked_spam column must never be read.
  await exec(
    "INSERT INTO spam_screenouts (site_id, date, honeypot, too_fast, marked_spam) VALUES ('recA','2026-10-20',3,1,50), ('recB','2026-10-21',2,0,40)",
  );
  const rep = (id: string, sentAt: string | null, by: string | null) =>
    exec(
      "INSERT INTO reports (id, site_id, report_id, sent_at, approved_by) VALUES (?, 'recA', ?, ?, ?)",
      [id, id, sentAt, by],
    );
  await rep("r1", "2026-09-01T16:07:00Z", "dashboard");
  await rep("r2", "2026-09-02T16:07:00Z", "test send via Claude");
  await rep("r3", "2026-09-03T16:07:00Z", null);
  await rep("r4", null, "dashboard");
  await event("e1", "pr_automerged", "2026-10-20T10:00:00Z");
  await event("e2", "vuln_cleared", "2026-10-21T10:00:00Z");
}

async function event(id: string, type: string, createdAt: string): Promise<void> {
  await exec(
    "INSERT INTO fleet_events (id, ts, type, summary, created_at) VALUES (?, ?, ?, 's', ?)",
    [id, createdAt, type, createdAt],
  );
}

const MODEL = {
  cards: [
    { tier: "broken", items: [{ key: "vuln:recA" }, { key: "renovate:recA:12" }], setup: [] },
    { tier: "watch", items: [], setup: [{ reason: "no GA4" }] },
  ],
  cardless: [{ key: "url-probe-stale" }],
  summary: { preLaunch: 1 },
} as unknown as CockpitModel;

type Gh = GitHubReads & { calls: string[] };
function github(over: Partial<GitHubReads> = {}, logs: Record<number, string> = {}): Gh {
  const calls: string[] = [];
  return {
    calls,
    conductorLog: async (id, attempt) => {
      calls.push(`log ${id}/${attempt}`);
      const l = logs[id];
      if (l === undefined) throw new Error(`no log for ${id}`);
      return l;
    },
    runConclusion: async (id) => {
      calls.push(`run ${id}`);
      return null;
    },
    mergesSince: async () => 4,
    ...over,
  };
}

async function write(
  run: typeof NIGHT_RUN,
  log: string,
  over: Partial<GitHubReads> = {},
  now = new Date("2026-10-26T08:20:00Z"),
): Promise<Awaited<ReturnType<typeof writeFleetDaily>>> {
  return writeFleetDaily({
    db,
    github: github(over, { [run.id]: log }),
    run,
    planned: PLANNED,
    cockpit: async () => MODEL,
    now,
  });
}

async function rows(): Promise<
  Array<{ night: string; counts: FleetDailyCounts; writtenAt: string }>
> {
  return readRecentRows(db, 100);
}

async function only(): Promise<FleetDailyCounts> {
  const r = await rows();
  expect(r).toHaveLength(1);
  return r[0]!.counts;
}

describe("the night key", () => {
  it("names the evening the 11:07pm PT clock ran in, and a run after midnight the evening before", () => {
    expect(nightOf("2026-10-26T06:07:05Z")).toBe("2026-10-25"); // 11:07pm PDT Sun
    expect(nightOf("2026-10-26T07:19:00Z")).toBe("2026-10-25"); // 12:19am PDT Mon
    expect(nightOf("2026-11-03T07:07:00Z")).toBe("2026-11-02"); // 11:07pm PST, after DST ends
  });

  it("agrees with the conductor's night start over a year, at the clock's own boundary", () => {
    const pacific = (ms: number) =>
      new Intl.DateTimeFormat("en-CA", {
        timeZone: "America/Los_Angeles",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }).format(new Date(ms));
    const day0 = Date.parse("2026-01-01T00:00:00Z");
    const instants: number[] = [];
    for (let d = 0; d < 365; d++) {
      const midnight = day0 + d * 24 * 3600_000;
      instants.push(midnight + 6 * 3600_000 + 7 * 60_000 - 1); // 06:06:59.999Z
      instants.push(midnight + 6 * 3600_000 + 7 * 60_000); // 06:07:00Z
      for (let h = 0; h < 24; h++) instants.push(midnight + h * 3600_000 + 30 * 60_000);
    }
    expect(CLOCK_UTC).toBe("06:07");
    for (const ms of instants)
      expect(nightOf(new Date(ms).toISOString())).toBe(pacific(nightStart(ms)));
  });

  it("a fallback that starts after the clock's 06:07Z keeps its own night, and the next clock's run is a new one", async () => {
    const FALLBACK = {
      ...NIGHT_RUN,
      id: 7001,
      event: "schedule",
      createdAt: "2026-12-01T19:20:57Z",
      startedAt: "2026-12-01T19:21:02Z",
    };
    const CLOCK = {
      ...NIGHT_RUN,
      id: 7002,
      createdAt: "2026-12-02T06:07:08Z",
      startedAt: "2026-12-02T06:07:12Z",
    };
    await write(FALLBACK, FULL_LOG, {}, new Date("2026-12-01T20:00:00Z"));
    await write(
      CLOCK,
      FULL_LOG.replaceAll("2026-10-26T", "2026-12-02T"),
      {},
      new Date("2026-12-02T08:00:00Z"),
    );
    const r = await rows();
    expect(r.map((x) => x.night)).toEqual(["2026-12-01", "2026-11-30"]);
    expect(r[0]!.counts.run.id).toBe(CLOCK.id);
    expect(r[1]!.counts.run.id).toBe(FALLBACK.id);
  });
});

describe("the conductor's log", () => {
  it("reads every step's outcome and the summary from GitHub's timestamped lines", () => {
    const log = parseConductorLog(FULL_LOG);
    expect(log.summary).toEqual({
      dispatched: 7,
      completed: 6,
      waitExceeded: 1,
      skipped: 0,
      dispatchFailed: 1,
      total: 8,
    });
    expect(log.steps["fleet-db-backup.yml"]).toEqual({
      outcome: "completed",
      runId: 101,
      conclusion: "success",
    });
    expect(log.steps["fleet-lighthouse.yml"]).toEqual({
      outcome: "running",
      runId: 105,
      conclusion: null,
    });
  });
});

describe("a full night", () => {
  it("writes one row, keyed by the night, with every planned step", async () => {
    const out = await write(NIGHT_RUN, FULL_LOG);
    expect(out).toEqual({ action: "wrote", night: "2026-10-25" });
    const c = await only();
    expect(Object.keys(c.steps).sort()).toEqual([...PLANNED].sort());
    expect(c.steps["fleet-smoke.yml"]).toEqual({
      outcome: "completed",
      runId: 106,
      conclusion: "failure",
    });
  });

  it("records a failed dispatch as a failed step, never drops it", async () => {
    await write(NIGHT_RUN, FULL_LOG);
    const c = await only();
    expect(c.steps["fleet-prismic-drift.yml"]).toMatchObject({
      outcome: "failed",
      runId: null,
      conclusion: "dispatch-failed",
    });
  });

  it("writes ladder version 2, the production signals (P1-78c)", async () => {
    await write(NIGHT_RUN, FULL_LOG);
    expect((await only()).ladderVersion).toBe(2);
  });

  it("a re-run of the same night replaces the row, never adds one", async () => {
    await write(NIGHT_RUN, FULL_LOG);
    await exec(
      "INSERT INTO submissions (id, site_id, form_type, name, email, status, notify_status) VALUES ('s9','recA','contact','n','e','new','sent')",
    );
    await write(
      { ...NIGHT_RUN, attempt: 2, startedAt: "2026-10-26T15:00:00Z" },
      FULL_LOG,
      {},
      new Date("2026-10-26T16:00:00Z"),
    );
    const c = await only();
    expect(c.run.attempt).toBe(2);
    expect(c.leads.value?.new).toBe(3);
  });

  it("a re-run started after the next clock still replaces its own night, never adds one", async () => {
    await write(NIGHT_RUN, FULL_LOG);
    // Re-run at 11:20pm PT the next evening, whose own clock was missed: the attempt starts
    // in the next night, but the run was created in this one, and that names its row.
    const out = await write(
      { ...NIGHT_RUN, attempt: 2, startedAt: "2026-10-27T06:20:00Z" },
      FULL_LOG,
      {},
      new Date("2026-10-27T07:00:00Z"),
    );
    expect(out).toEqual({ action: "wrote", night: "2026-10-25" });
    expect((await only()).run.attempt).toBe(2);
  });

  it("counts leads by status and the notified real ones", async () => {
    await write(NIGHT_RUN, FULL_LOG);
    expect((await only()).leads).toEqual({
      value: { new: 2, read: 1, archived: 1, spamAuto: 1, spam: 1, notified: 2, notifiedEver: 3 },
    });
  });

  it("counts screen-outs from honeypot and too_fast, never the legacy marked_spam", async () => {
    await write(NIGHT_RUN, FULL_LOG);
    expect((await only()).screenouts).toEqual({ value: { honeypot: 5, tooFast: 1 } });
  });

  it("counts real sends only: a test send is out, a send with no approver is in", async () => {
    await write(NIGHT_RUN, FULL_LOG);
    expect((await only()).reportsSent).toEqual({ value: 2 });
  });

  it("counts the cockpit's verdicts: sites per tier and open items by key prefix", async () => {
    await write(NIGHT_RUN, FULL_LOG);
    const c = await only();
    expect(c.sites).toEqual({
      value: { cards: 2, tiers: { broken: 1, watch: 1 }, preLaunch: 1, setup: 1 },
    });
    expect(c.signals).toEqual({ value: { vuln: 1, renovate: 1, "url-probe-stale": 1 } });
  });

  it("stores a failed GitHub read as null with its reason, never 0", async () => {
    await write(NIGHT_RUN, FULL_LOG, {
      mergesSince: async () => {
        throw new Error("GET commits: 403");
      },
    });
    const c = await only();
    expect(c.prsMerged.value).toBeNull();
    expect(c.prsMerged.reason).toContain("403");
  });

  it("a cockpit that would not build is null with its reason, and the rest still writes", async () => {
    await writeFleetDaily({
      db,
      github: github({}, { [NIGHT_RUN.id]: FULL_LOG }),
      run: NIGHT_RUN,
      planned: PLANNED,
      cockpit: async () => {
        throw new Error("digest snapshot unreadable");
      },
      now: new Date("2026-10-26T08:20:00Z"),
    });
    const c = await only();
    expect(c.sites).toEqual({ value: null, reason: "cockpit: digest snapshot unreadable" });
    expect(c.leads.value).not.toBeNull();
  });

  it("counts the sites each step stamped since the run started", async () => {
    await write(NIGHT_RUN, FULL_LOG);
    const cov = (await only()).coverage.value!;
    // Gamma (building) was stamped too, but coverage counts maintained sites only.
    expect(cov.security_audit_at).toEqual({ value: 1 });
    expect(cov.last_smoke_at).toEqual({ value: 1 });
    expect(cov.prismic_models_checked_at).toEqual({ value: 0 });
    // Lighthouse was still running at the write: its stamps land after it, so not 0.
    expect(cov.lighthouse_at).toEqual({
      value: null,
      reason: "run 105 was still running when this row was written",
    });
  });

  it("a step the guard skipped has no coverage count, not 0", async () => {
    await write(
      NIGHT_RUN,
      FULL_LOG.replace(
        "NIGHTLY fleet-form-e2e.yml dispatched run=107 at=2026-10-26T07:55:00Z",
        "NIGHTLY fleet-form-e2e.yml skipped: run 555 (created 2026-10-26T02:30:00Z) was dispatched by the conductor this night (since 2026-10-26T06:07:00Z)",
      ).replace("NIGHTLY fleet-form-e2e.yml run=107 conclusion=success minutes=5\n", ""),
    );
    expect((await only()).coverage.value!.form_e2e_checked_at).toEqual({
      value: null,
      reason: "skipped by the guard: run 555 ran it before this night's run began",
    });
  });

  it("counts a stamp in the same second as a run start given without milliseconds", async () => {
    await exec(
      "UPDATE site_health SET last_smoke_at = '2026-10-26T06:07:10.500Z' WHERE site_id = 'recB'",
    );
    await write(NIGHT_RUN, FULL_LOG);
    expect((await only()).coverage.value!.last_smoke_at).toEqual({ value: 2 });
  });
});

describe("the runs that are not a full night", () => {
  it("the guard's skip run writes nothing, and leaves the night's steps as they were", async () => {
    await write(NIGHT_RUN, FULL_LOG);
    const before = await rows();
    const out = await write(
      {
        ...NIGHT_RUN,
        id: 9002,
        createdAt: "2026-10-26T07:19:00Z",
        startedAt: "2026-10-26T07:19:02Z",
        event: "schedule",
        conclusion: "success",
      },
      SKIP_LOG,
    );
    expect(out.action).toBe("none");
    expect(await rows()).toEqual(before);
  });

  it("the guard's skip run writes nothing when the night has no row yet", async () => {
    // The clock's run finished, but the write of its row failed; then the fallback skips all.
    const out = await write(
      {
        ...NIGHT_RUN,
        id: 9002,
        createdAt: "2026-10-26T07:19:00Z",
        startedAt: "2026-10-26T07:19:02Z",
        event: "schedule",
        conclusion: "success",
      },
      SKIP_LOG,
    );
    expect(out.action).toBe("none");
    expect(await rows()).toEqual([]);
  });

  it("a guard run that dispatches what the clock's dispatch failed on merges, never replaces the night", async () => {
    await write(NIGHT_RUN, FULL_LOG);
    const before = (await only()).steps;
    const retry = logOf(
      [
        ...PLANNED.filter((f) => f !== "fleet-prismic-drift.yml").map(
          (f) =>
            `NIGHTLY ${f} skipped: run 1 (created 2026-10-26T06:07:13Z) was dispatched by the conductor this night (since 2026-10-26T06:07:00Z)`,
        ),
        "NIGHTLY fleet-prismic-drift.yml dispatched run=110 at=2026-10-26T07:19:05Z",
        "NIGHTLY fleet-prismic-drift.yml run=110 conclusion=success minutes=4",
      ],
      "NIGHTLY_CONDUCTOR_SUMMARY dispatched=1 completed=1 wait_exceeded=0 skipped=7 dispatch_failed=0 total=8",
    );
    // "Re-run failed jobs": attempt 2 of the same run, so the same night.
    const out = await write({ ...NIGHT_RUN, attempt: 2, startedAt: "2026-10-26T07:19:00Z" }, retry);
    expect(out).toEqual({ action: "merged", night: "2026-10-25" });
    const c = await only();
    expect(c.steps["fleet-prismic-drift.yml"]).toEqual({
      outcome: "completed",
      runId: 110,
      conclusion: "success",
    });
    for (const f of PLANNED.filter((x) => x !== "fleet-prismic-drift.yml"))
      expect(c.steps[f]).toEqual(before[f]);
    expect(c.run.id).toBe(NIGHT_RUN.id);
    expect(c.run.attempt).toBe(1);
    expect(c.deps.value!.sites.recA!.packages).toEqual(["kit@2", "vite@5"]);
  });

  it("reads this attempt's log, not the latest attempt's", async () => {
    const gh = github({}, { [NIGHT_RUN.id]: FULL_LOG });
    await writeFleetDaily({
      db,
      github: gh,
      run: { ...NIGHT_RUN, attempt: 3 },
      planned: PLANNED,
      cockpit: async () => MODEL,
      now: new Date("2026-10-26T08:20:00Z"),
    });
    expect(gh.calls[0]).toBe(`log ${NIGHT_RUN.id}/3`);
  });

  it("an --only run merges its steps into the night and leaves the other steps as they were", async () => {
    await write(NIGHT_RUN, FULL_LOG);
    const before = (await only()).steps;
    const out = await write(
      {
        ...NIGHT_RUN,
        id: 9003,
        createdAt: "2026-10-26T16:51:00Z",
        startedAt: "2026-10-26T16:51:05Z",
        conclusion: "success",
      },
      ONLY_SMOKE_LOG,
    );
    expect(out).toEqual({ action: "merged", night: "2026-10-25" });
    const c = await only();
    expect(c.steps["fleet-smoke.yml"]).toEqual({
      outcome: "completed",
      runId: 201,
      conclusion: "success",
    });
    for (const f of PLANNED.filter((x) => x !== "fleet-smoke.yml"))
      expect(c.steps[f]).toEqual(before[f]);
    expect(c.merges).toEqual([
      { runId: 9003, startedAt: "2026-10-26T16:51:05Z", steps: ["fleet-smoke.yml"] },
    ]);
  });

  it("an --only dispatch that failed never overwrites the result the night holds", async () => {
    await write(NIGHT_RUN, FULL_LOG);
    const failed = logOf(
      ["NIGHTLY fleet-smoke.yml dispatch=failed error=POST …/dispatches: 500 boom"],
      "NIGHTLY_CONDUCTOR_SUMMARY dispatched=0 completed=0 wait_exceeded=0 skipped=0 dispatch_failed=1 total=1",
    );
    await write(
      {
        ...NIGHT_RUN,
        id: 9005,
        createdAt: "2026-10-26T16:51:00Z",
        startedAt: "2026-10-26T16:51:05Z",
      },
      failed,
    );
    expect((await only()).steps["fleet-smoke.yml"]).toEqual({
      outcome: "completed",
      runId: 106,
      conclusion: "failure",
    });
  });

  it("a slow --only re-run reads as running after its write, and the next night fills its conclusion", async () => {
    await write(NIGHT_RUN, FULL_LOG);
    const slow = logOf(
      [
        "NIGHTLY fleet-smoke.yml dispatched run=201 at=2026-10-26T16:51:10Z",
        "NIGHTLY fleet-smoke.yml run=201 still in_progress after 30 min; moving on, it files its own issue if it fails",
      ],
      "NIGHTLY_CONDUCTOR_SUMMARY dispatched=1 completed=0 wait_exceeded=1 skipped=0 dispatch_failed=0 total=1",
    );
    const out = await write(
      {
        ...NIGHT_RUN,
        id: 9003,
        createdAt: "2026-10-26T16:51:00Z",
        startedAt: "2026-10-26T16:51:05Z",
      },
      slow,
    );
    expect(out).toEqual({ action: "merged", night: "2026-10-25" });
    expect((await only()).steps["fleet-smoke.yml"]).toEqual({
      outcome: "running",
      runId: 201,
      conclusion: null,
    });
    await write(
      {
        ...NIGHT_RUN,
        id: 9101,
        createdAt: "2026-10-27T06:07:05Z",
        startedAt: "2026-10-27T06:07:10Z",
      },
      FULL_LOG,
      { runConclusion: async (id) => (id === 201 ? "success" : null) },
      new Date("2026-10-27T08:20:00Z"),
    );
    const night = (await rows()).find((r) => r.night === "2026-10-25")!;
    expect(night.counts.steps["fleet-smoke.yml"]).toEqual({
      outcome: "completed",
      runId: 201,
      conclusion: "success",
    });
  });

  it("a re-read of an older night never puts a filled step back to running, which nothing would fill again", async () => {
    await write(NIGHT_RUN, FULL_LOG);
    await write(
      {
        ...NIGHT_RUN,
        id: 9101,
        createdAt: "2026-10-27T06:07:05Z",
        startedAt: "2026-10-27T06:07:10Z",
      },
      FULL_LOG,
      { runConclusion: async (id) => (id === 105 ? "success" : null) },
      new Date("2026-10-27T08:20:00Z"),
    );
    const older = async () => (await rows()).find((r) => r.night === "2026-10-25")!;
    const filled = { outcome: "completed", runId: 105, conclusion: "success" };
    expect((await older()).counts.steps["fleet-lighthouse.yml"]).toEqual(filled);
    await write(NIGHT_RUN, FULL_LOG);
    expect((await older()).counts.steps["fleet-lighthouse.yml"]).toEqual(filled);
  });

  it.each([
    ["no result", null],
    [
      "a failed dispatch",
      { outcome: "failed", runId: null, conclusion: "dispatch-failed", error: "HTTP 500" },
    ],
    ["a running step", { outcome: "running", runId: 106, conclusion: null }],
    ["a filled skipped step", { outcome: "skipped", runId: 106, conclusion: "success" }],
  ])("a slow re-run on an older night leaves %s as it was", async (_, stored) => {
    await write(NIGHT_RUN, FULL_LOG);
    await write(
      {
        ...NIGHT_RUN,
        id: 9101,
        createdAt: "2026-10-27T06:07:05Z",
        startedAt: "2026-10-27T06:07:10Z",
      },
      FULL_LOG,
      {},
      new Date("2026-10-27T08:20:00Z"),
    );
    const older = async () => (await rows()).find((r) => r.night === "2026-10-25")!;
    const row = await older();
    const counts = {
      ...row.counts,
      steps: { ...row.counts.steps, "fleet-smoke.yml": stored as StepResult | null },
    };
    await upsertRow(db, { ...row, counts });
    const slow = logOf(
      [
        "NIGHTLY fleet-smoke.yml dispatched run=406 at=2026-10-26T16:51:10Z",
        "NIGHTLY fleet-smoke.yml run=406 still in_progress after 30 min; moving on, it files its own issue if it fails",
      ],
      "NIGHTLY_CONDUCTOR_SUMMARY dispatched=1 completed=0 wait_exceeded=1 skipped=0 dispatch_failed=0 total=1",
    );
    const out = await write(
      {
        ...NIGHT_RUN,
        id: 9003,
        createdAt: "2026-10-26T16:51:00Z",
        startedAt: "2026-10-26T16:51:05Z",
      },
      slow,
    );
    expect(out.action).toBe("none");
    expect((await older()).counts.steps["fleet-smoke.yml"]).toEqual(stored);
  });

  it("a slow --only re-run keeps the coverage the night already counted", async () => {
    await write(NIGHT_RUN, FULL_LOG);
    const before = (await only()).coverage.value!;
    expect(before.security_audit_at).toEqual({ value: 1 });
    await write(
      {
        ...NIGHT_RUN,
        id: 9003,
        createdAt: "2026-10-26T16:51:00Z",
        startedAt: "2026-10-26T16:51:05Z",
      },
      logOf(
        [
          "NIGHTLY fleet-security.yml dispatched run=301 at=2026-10-26T16:51:10Z",
          "NIGHTLY fleet-security.yml run=301 still in_progress after 30 min; moving on, it files its own issue if it fails",
        ],
        "NIGHTLY_CONDUCTOR_SUMMARY dispatched=1 completed=0 wait_exceeded=1 skipped=0 dispatch_failed=0 total=1",
      ),
    );
    const after = await only();
    expect(after.steps["fleet-security.yml"]!.outcome).toBe("running");
    expect(after.coverage.value).toEqual(before);
  });

  it("a cut --only log with no summary never overwrites a step the night already completed", async () => {
    await write(NIGHT_RUN, FULL_LOG);
    const before = await rows();
    const cut = `${ts}##[group]Run node scripts/nightly-conductor.mjs --ref main\n${ts}NIGHTLY_CONDUCTOR_PLAN total=1\n${ts}NIGHTLY fleet-smoke.yml dispatched run=201 at=2026-10-26T16:51:10Z`;
    const out = await write(
      {
        ...NIGHT_RUN,
        id: 9003,
        createdAt: "2026-10-26T16:51:00Z",
        startedAt: "2026-10-26T16:51:05Z",
      },
      cut,
    );
    expect(out.action).toBe("none");
    expect(await rows()).toEqual(before);
    expect((await only()).steps["fleet-smoke.yml"]).toEqual({
      outcome: "completed",
      runId: 106,
      conclusion: "failure",
    });
  });

  it("a daytime --only run never makes a row of its own date", async () => {
    await write(NIGHT_RUN, FULL_LOG);
    await write(
      {
        ...NIGHT_RUN,
        id: 9003,
        createdAt: "2026-10-26T16:51:00Z",
        startedAt: "2026-10-26T16:51:05Z",
      },
      ONLY_SMOKE_LOG,
    );
    expect((await rows()).map((r) => r.night)).toEqual(["2026-10-25"]);
  });

  it("an --only run whose night has no row writes nothing", async () => {
    const out = await write(
      {
        ...NIGHT_RUN,
        id: 9003,
        createdAt: "2026-10-26T16:51:00Z",
        startedAt: "2026-10-26T16:51:05Z",
      },
      ONLY_SMOKE_LOG,
    );
    expect(out.action).toBe("none");
    expect(await rows()).toEqual([]);
  });

  it("an --only run merges only into its own night, never the night before within 24 hours", async () => {
    // A fallback run at 19:20Z names the night that started at 06:07Z the same day.
    await write(
      {
        ...NIGHT_RUN,
        id: 9010,
        event: "schedule",
        createdAt: "2026-10-26T19:20:57Z",
        startedAt: "2026-10-26T19:21:02Z",
      },
      FULL_LOG,
    );
    const before = await rows();
    // 10h49m later, but past the clock at 06:07Z on 10-27: that is the next night, with no row.
    const out = await write(
      {
        ...NIGHT_RUN,
        id: 9004,
        createdAt: "2026-10-27T06:10:00Z",
        startedAt: "2026-10-27T06:10:05Z",
      },
      ONLY_SMOKE_LOG,
    );
    expect(out.action).toBe("none");
    expect(await rows()).toEqual(before);
  });

  it("a log with no summary line is refused, not read as a skip", async () => {
    await expect(write(NIGHT_RUN, `${ts}nothing here`)).rejects.toThrow(
      /NIGHTLY_CONDUCTOR_SUMMARY/,
    );
  });

  it("a conductor run off main writes nothing", async () => {
    const out = await write({ ...NIGHT_RUN, headBranch: "claude/x" }, FULL_LOG);
    expect(out.action).toBe("none");
  });
});

/** #1769 item 3: a conductor that died before its summary still printed its plan line. */
describe("a conductor that died before its summary", () => {
  const withoutSummary = (log: string) =>
    log.replace(/\n[^\n]*NIGHTLY_CONDUCTOR_SUMMARY[^\n]*$/, "");
  const withPlan = (log: string, total: number) =>
    withoutSummary(log).replace(
      `${ts}NIGHTLY `,
      `${ts}NIGHTLY_CONDUCTOR_PLAN total=${total}\n${ts}NIGHTLY `,
    );

  it("a full plan with no summary is a full night, and its steps are written", async () => {
    const out = await write(NIGHT_RUN, withPlan(FULL_LOG, 8));
    expect(out).toEqual({ action: "wrote", night: "2026-10-25" });
    const c = await only();
    expect(c.steps["fleet-db-backup.yml"]).toEqual({
      outcome: "completed",
      runId: 101,
      conclusion: "success",
    });
    expect(Object.keys(c.steps)).toHaveLength(PLANNED.length);
  });

  it("a step dispatched with no later line reads as running, and a step never named is null", async () => {
    const cut = withPlan(FULL_LOG, 8)
      .replace("NIGHTLY fleet-smoke.yml run=106 conclusion=failure minutes=30\n", "")
      .replace("NIGHTLY daily-reports.yml dispatched run=108 at=2026-10-26T08:00:00Z\n", "")
      .replace("NIGHTLY daily-reports.yml run=108 conclusion=success minutes=4", "");
    await write(NIGHT_RUN, cut);
    const c = await only();
    expect(c.steps["fleet-smoke.yml"]).toEqual({
      outcome: "running",
      runId: 106,
      conclusion: null,
    });
    expect(c.steps["daily-reports.yml"]).toBeNull();
  });

  it("a plan line with no nightly line after it still writes the night, its steps not run", async () => {
    const plan = `${ts}##[group]Run node scripts/nightly-conductor.mjs --ref main\n${ts}NIGHTLY_CONDUCTOR_PLAN total=8`;
    expect(await write(NIGHT_RUN, plan)).toEqual({ action: "wrote", night: "2026-10-25" });
    const c = await only();
    expect(Object.keys(c.steps)).toHaveLength(PLANNED.length);
    expect(Object.values(c.steps).every((s) => s === null)).toBe(true);
  });

  it("a plan for fewer nightlies with no summary is an --only run, and merges", async () => {
    await write(NIGHT_RUN, FULL_LOG);
    const out = await write(
      {
        ...NIGHT_RUN,
        id: 9003,
        createdAt: "2026-10-26T16:51:00Z",
        startedAt: "2026-10-26T16:51:05Z",
      },
      withPlan(ONLY_SMOKE_LOG, 1),
    );
    expect(out).toEqual({ action: "merged", night: "2026-10-25" });
    expect((await only()).steps["fleet-smoke.yml"]).toEqual({
      outcome: "completed",
      runId: 201,
      conclusion: "success",
    });
  });
});

describe("the next night", () => {
  const NEXT = {
    ...NIGHT_RUN,
    id: 9101,
    createdAt: "2026-10-27T06:07:05Z",
    startedAt: "2026-10-27T06:07:10Z",
  };

  it("fills in the conclusion of a run the conductor stopped waiting for", async () => {
    await write(NIGHT_RUN, FULL_LOG);
    await write(
      NEXT,
      FULL_LOG.replaceAll("2026-10-26T", "2026-10-27T"),
      {
        runConclusion: async (id) => (id === 105 ? "success" : null),
      },
      new Date("2026-10-27T08:20:00Z"),
    );
    const prev = (await rows()).find((r) => r.night === "2026-10-25")!.counts;
    expect(prev.steps["fleet-lighthouse.yml"]).toEqual({
      outcome: "completed",
      runId: 105,
      conclusion: "success",
    });
  });

  it("fills in the conclusion of a step the guard skipped on that night, keeping it skipped", async () => {
    const SKIPPED_FORM = FULL_LOG.replace(
      "NIGHTLY fleet-form-e2e.yml dispatched run=107 at=2026-10-26T07:55:00Z",
      "NIGHTLY fleet-form-e2e.yml skipped: run 555 (created 2026-10-26T02:30:00Z) was dispatched by the conductor this night (since 2026-10-26T06:07:00Z)",
    ).replace("NIGHTLY fleet-form-e2e.yml run=107 conclusion=success minutes=5\n", "");
    await write(NIGHT_RUN, SKIPPED_FORM);
    await write(
      NEXT,
      FULL_LOG.replaceAll("2026-10-26T", "2026-10-27T"),
      { runConclusion: async (id) => (id === 555 ? "success" : null) },
      new Date("2026-10-27T08:20:00Z"),
    );
    expect(
      (await rows()).find((r) => r.night === "2026-10-25")!.counts.steps["fleet-form-e2e.yml"],
    ).toEqual({
      outcome: "skipped",
      runId: 555,
      conclusion: "success",
    });
  });

  it("adds tonight's events to the previous row's total, never re-counting it", async () => {
    await write(NIGHT_RUN, FULL_LOG);
    expect((await only()).events).toEqual({ value: { pr_automerged: 1, vuln_cleared: 1 } });
    await event("e3", "pr_automerged", "2026-10-26T20:00:00Z");
    await write(NEXT, FULL_LOG, {}, new Date("2026-10-27T08:20:00Z"));
    // A re-run of the next night takes the same base, not its own earlier row.
    await write({ ...NEXT, attempt: 2 }, FULL_LOG, {}, new Date("2026-10-27T09:00:00Z"));
    const next = (await rows()).find((r) => r.night === "2026-10-26")!.counts;
    expect(next.events).toEqual({ value: { pr_automerged: 2, vuln_cleared: 1 } });
  });

  it("takes the base from the newest earlier row, not an older one", async () => {
    const third = {
      ...NIGHT_RUN,
      id: 9201,
      createdAt: "2026-10-28T06:07:05Z",
      startedAt: "2026-10-28T06:07:10Z",
    };
    await write(NIGHT_RUN, FULL_LOG, { mergesSince: async () => 10 });
    await write(NEXT, FULL_LOG, { mergesSince: async () => 3 }, new Date("2026-10-27T08:20:00Z"));
    await event("e5", "pr_automerged", "2026-10-27T20:00:00Z");
    await write(third, FULL_LOG, { mergesSince: async () => 2 }, new Date("2026-10-28T08:20:00Z"));
    const r = (await rows()).find((x) => x.night === "2026-10-27")!.counts;
    expect(r.prsMerged).toEqual({ value: 15 });
    expect(r.events).toEqual({ value: { pr_automerged: 2, vuln_cleared: 1 } });
  });

  it("counts nothing written after the row's own cut-off, so the next night cannot count it twice", async () => {
    const until: string[] = [];
    await event("late", "pr_automerged", "2026-10-26T08:20:01Z");
    await write(NIGHT_RUN, FULL_LOG, {
      mergesSince: async (_s, u) => {
        until.push(u);
        return 1;
      },
    });
    expect((await only()).events).toEqual({ value: { pr_automerged: 1, vuln_cleared: 1 } });
    expect(until).toEqual(["2026-10-26T08:20:00.000Z"]);
    await write(NEXT, FULL_LOG, {}, new Date("2026-10-27T08:20:00Z"));
    const next = (await rows()).find((x) => x.night === "2026-10-26")!.counts;
    expect(next.events).toEqual({ value: { pr_automerged: 2, vuln_cleared: 1 } });
  });

  it("adds tonight's merges to the previous total, read since that row was written", async () => {
    const since: string[] = [];
    await write(NIGHT_RUN, FULL_LOG, { mergesSince: async () => 30 });
    await write(
      NEXT,
      FULL_LOG,
      {
        mergesSince: async (s) => {
          since.push(s);
          return 3;
        },
      },
      new Date("2026-10-27T08:20:00Z"),
    );
    expect(since).toEqual(["2026-10-26T08:20:00.000Z"]);
    expect((await rows()).find((r) => r.night === "2026-10-26")!.counts.prsMerged).toEqual({
      value: 33,
    });
  });

  it("re-running a night after a later one exists merges its steps and keeps its counts", async () => {
    await write(NIGHT_RUN, FULL_LOG);
    await event("e9", "pr_automerged", "2026-10-26T12:00:00Z");
    await write(NEXT, FULL_LOG, {}, new Date("2026-10-27T08:20:00Z"));
    const before = (await rows()).find((r) => r.night === "2026-10-25")!;
    // A later night's smoke stamp: 10-25's re-run must not count it as its own.
    await exec("UPDATE site_health SET last_smoke_at = ? WHERE site_id = 'recB'", [
      "2026-10-27T07:40:00.000Z",
    ]);
    // "Re-run all jobs" on the 10-25 conductor, three days on: the guard skips nothing.
    const out = await write(
      { ...NIGHT_RUN, attempt: 2, startedAt: "2026-10-28T16:00:00Z" },
      FULL_LOG.replace("run=106 conclusion=failure", "run=106 conclusion=success"),
      {},
      new Date("2026-10-28T16:30:00Z"),
    );
    expect(out).toEqual({ action: "merged", night: "2026-10-25" });
    const after = (await rows()).find((r) => r.night === "2026-10-25")!;
    expect(after.writtenAt).toBe(before.writtenAt);
    expect(after.counts.events).toEqual(before.counts.events);
    expect(after.counts.coverage).toEqual(before.counts.coverage);
    expect(after.counts.steps["fleet-smoke.yml"]).toMatchObject({ conclusion: "success" });
  });

  it("a night with no row, written after a later night, writes nothing", async () => {
    await write(NEXT, FULL_LOG, {}, new Date("2026-10-27T08:20:00Z"));
    // The 10-25 write failed that night and is re-run two days on.
    const out = await write(NIGHT_RUN, FULL_LOG, {}, new Date("2026-10-27T20:00:00Z"));
    expect(out.action).toBe("none");
    expect((await rows()).map((r) => r.night)).toEqual(["2026-10-26"]);
  });

  it("never prunes an old night: the table is the history", async () => {
    await exec(
      "INSERT INTO fleet_daily (night, counts, written_at) VALUES ('2026-06-01', ?, '2026-06-02T08:00:00Z')",
      [
        JSON.stringify({
          run: { createdAt: "2026-06-02T06:07:00Z" },
          deps: { value: null, reason: "x" },
          events: { value: null, reason: "x" },
          prsMerged: { value: null, reason: "x" },
          steps: {},
        }),
      ],
    );
    await write(NIGHT_RUN, FULL_LOG);
    expect((await rows()).map((r) => r.night)).toEqual(["2026-10-25", "2026-06-01"]);
  });
});

describe("the dependency lists", () => {
  it("counts a package that crosses 90 days tonight as deps-far in tonight's row", async () => {
    // Beta is never read, so it cannot cross 90 days; Alpha's kit@2 and vite@5 are first read
    // on 2026-07-01, and tonight is 116 nights later.
    await exec(
      "UPDATE site_health SET deps_behind_packages = NULL, deps_behind_packages_at = NULL WHERE site_id = 'recB'",
    );
    await write(
      {
        ...NIGHT_RUN,
        id: 8001,
        createdAt: "2026-07-01T06:07:05Z",
        startedAt: "2026-07-01T06:07:10Z",
      },
      FULL_LOG,
      {},
      new Date("2026-07-02T08:20:00Z"),
    );
    const now = new Date("2026-10-26T08:20:00Z");
    await writeFleetDaily({
      db,
      github: github({}, { [NIGHT_RUN.id]: FULL_LOG }),
      run: NIGHT_RUN,
      planned: PLANNED,
      // The real cockpit, given the night's own readings as the writer passes them.
      cockpit: (deps) => nightCockpit(db, now, deps),
      now,
    });
    const tonight = (await rows()).find((r) => r.night === "2026-10-25")!.counts;
    expect(tonight.signals.value!["deps-far"]).toBe(1);
  });

  it("stores tonight's list, and null for a site whose stamp did not advance", async () => {
    await write(NIGHT_RUN, FULL_LOG);
    const deps = (await only()).deps.value!;
    expect(deps.sites.recA!.packages).toEqual(["kit@2", "vite@5"]);
    expect(deps.sites.recA!.firstSeen).toEqual({ "kit@2": "2026-10-25", "vite@5": "2026-10-25" });
    expect(deps.sites.recB!.packages).toBeNull();
    expect(deps.sites.recB!.reason).toContain("not read tonight");
    expect(deps.behind).toBe(2);
    expect(Object.keys(deps.sites)).toEqual(["recA", "recB"]);
  });

  it("a merge re-reads the coverage its steps stamped", async () => {
    await write(NIGHT_RUN, FULL_LOG);
    expect((await only()).coverage.value!.last_smoke_at).toEqual({ value: 1 });
    await exec("UPDATE site_health SET last_smoke_at = ? WHERE site_id = 'recB'", [
      "2026-10-26T17:20:00.000Z",
    ]);
    await write(
      {
        ...NIGHT_RUN,
        id: 9003,
        createdAt: "2026-10-26T16:51:00Z",
        startedAt: "2026-10-26T16:51:05Z",
      },
      ONLY_SMOKE_LOG,
    );
    expect((await only()).coverage.value!.last_smoke_at).toEqual({ value: 2 });
  });

  it("a deps re-read that fails during a merge keeps the night's reading", async () => {
    await write(NIGHT_RUN, FULL_LOG);
    const before = (await only()).deps;
    await exec("ALTER TABLE site_health RENAME TO site_health_gone");
    await write(
      {
        ...NIGHT_RUN,
        id: 9004,
        createdAt: "2026-10-26T17:00:00Z",
        startedAt: "2026-10-26T17:00:05Z",
      },
      ONLY_SECURITY_LOG,
    );
    const c = await only();
    expect(c.deps).toEqual(before);
    expect(c.coverage.value).not.toBeNull();
  });

  it("a list the row could not take because fleet-security was still running says so", async () => {
    await write(
      NIGHT_RUN,
      FULL_LOG.replace(
        "NIGHTLY fleet-security.yml run=104 conclusion=success minutes=20",
        "NIGHTLY fleet-security.yml run=104 still in_progress after 30 min; moving on, it files its own issue if it fails",
      ),
    );
    const deps = (await only()).deps.value!;
    expect(deps.sites.recB!.packages).toBeNull();
    expect(deps.sites.recB!.reason).toContain("fleet-security run 104 was still running");
  });

  it("an --only security run re-reads the lists for that night", async () => {
    await write(NIGHT_RUN, FULL_LOG);
    await exec(
      "UPDATE site_health SET deps_behind_packages = ?, deps_behind_packages_at = ? WHERE site_id = 'recB'",
      [JSON.stringify(["old@1"]), "2026-10-26T17:10:00.000Z"],
    );
    await write(
      {
        ...NIGHT_RUN,
        id: 9004,
        createdAt: "2026-10-26T17:00:00Z",
        startedAt: "2026-10-26T17:00:05Z",
      },
      ONLY_SECURITY_LOG,
    );
    const deps = (await only()).deps.value!;
    expect(deps.sites.recB!.packages).toEqual(["old@1"]);
    // Alpha's re-read failed (its stamp did not move): the night's reading stands.
    expect(deps.sites.recA!.packages).toEqual(["kit@2", "vite@5"]);
  });

  it("ages each key across nights, resets one the site upgraded, and skips a null night", () => {
    const n1 = ageDeps(
      [
        {
          id: "s",
          name: "S",
          packages: JSON.stringify(["a@1", "b@2"]),
          at: "2026-10-01T07:00:00Z",
        },
      ],
      null,
      "2026-09-30",
      "2026-10-01T06:00:00Z",
    );
    // Night 2: no reading. Nothing resets, nothing ends.
    const n2 = ageDeps(
      [{ id: "s", name: "S", packages: JSON.stringify(["a@1"]), at: "2026-10-01T07:00:00Z" }],
      n1.sites,
      "2026-10-01",
      "2026-10-02T06:00:00Z",
    );
    expect(n2.sites.s!.packages).toBeNull();
    expect(n2.sites.s!.firstSeen).toEqual({ "a@1": "2026-09-30", "b@2": "2026-09-30" });
    // Night 3: b upgraded (b@2 gone), c appears.
    const n3 = ageDeps(
      [
        {
          id: "s",
          name: "S",
          packages: JSON.stringify(["a@1", "c@3"]),
          at: "2026-10-03T07:00:00Z",
        },
      ],
      n2.sites,
      "2026-10-02",
      "2026-10-03T06:00:00Z",
    );
    expect(n3.sites.s!.firstSeen).toEqual({ "a@1": "2026-09-30", "c@3": "2026-10-02" });
    // Night 4: b@2 is back, so its run starts again.
    const n4 = ageDeps(
      [
        {
          id: "s",
          name: "S",
          packages: JSON.stringify(["a@1", "b@2"]),
          at: "2026-10-04T07:00:00Z",
        },
      ],
      n3.sites,
      "2026-10-03",
      "2026-10-04T06:00:00Z",
    );
    expect(n4.sites.s!.firstSeen).toEqual({ "a@1": "2026-09-30", "b@2": "2026-10-03" });
  });

  it("carries first-seen dates from the newest row that has them, past a night whose deps read failed", async () => {
    const first = {
      ...NIGHT_RUN,
      createdAt: "2026-10-24T06:07:05Z",
      startedAt: "2026-10-24T06:07:10Z",
    };
    await exec("UPDATE site_health SET deps_behind_packages_at = ? WHERE site_id = 'recA'", [
      "2026-10-24T06:30:00.000Z",
    ]);
    await write(first, FULL_LOG, {}, new Date("2026-10-24T08:20:00Z"));
    await exec(
      "INSERT INTO fleet_daily (night, counts, written_at) VALUES ('2026-10-24', ?, '2026-10-25T08:20:00Z')",
      [
        JSON.stringify({
          ...(await rows())[0]!.counts,
          run: { ...NIGHT_RUN, createdAt: "2026-10-25T06:07:05Z" },
          deps: { value: null, reason: "deps: boom" },
        }),
      ],
    );
    await exec("UPDATE site_health SET deps_behind_packages_at = ? WHERE site_id = 'recA'", [
      "2026-10-26T06:30:00.000Z",
    ]);
    await write(NIGHT_RUN, FULL_LOG);
    const r = (await rows()).find((x) => x.night === "2026-10-25")!.counts;
    expect(r.deps.value!.sites.recA!.firstSeen["vite@5"]).toBe("2026-10-23");
  });
});

describe("first-parent merges", () => {
  const UNTIL = "2026-10-27T00:00:00.000Z";
  const AT = "2026-10-26T00:00:00Z";
  it("counts the PR commits on main's first-parent line, not a merged branch's own commits", () => {
    const c = new Map([
      [
        "h",
        {
          parents: ["g", "x2"],
          message: "Merge pull request #12 from a/b",
          committer: "web-flow",
          committedAt: AT,
        },
      ],
      ["x2", { parents: ["x1"], message: "wip (#999)", committer: "web-flow", committedAt: AT }],
      [
        "g",
        {
          parents: ["f"],
          message: "feat: thing (#11)\n\nbody",
          committer: "web-flow",
          committedAt: AT,
        },
      ],
      [
        "f",
        { parents: ["e"], message: "chore: direct push", committer: "web-flow", committedAt: AT },
      ],
      [
        "e",
        { parents: ["d"], message: "fix: other (#10)", committer: "web-flow", committedAt: AT },
      ],
    ]);
    expect(countFirstParentMerges("h", c, UNTIL)).toBe(3);
    expect(countFirstParentMerges(null, c, UNTIL)).toBe(0);
  });

  it("counts a squash or a merge commit only when GitHub's web-flow committed it, never a direct push or a person's merge", () => {
    const c = new Map([
      [
        "h",
        {
          parents: ["g"],
          message: "fix: direct push (#20)",
          committer: "tucksravin",
          committedAt: AT,
        },
      ],
      [
        "g",
        { parents: ["f"], message: "feat: squash (#11)", committer: "web-flow", committedAt: AT },
      ],
      [
        "f",
        {
          parents: [],
          message: "Merge pull request #9 from a/b",
          committer: "tucksravin",
          committedAt: AT,
        },
      ],
    ]);
    // g is web-flow's squash; f is a merge commit a person made, so it does not count.
    expect(countFirstParentMerges("h", c, UNTIL)).toBe(1);
  });

  it("counts only commits committed by the cut-off, and walks past newer ones to reach them", () => {
    const c = new Map([
      [
        "h",
        {
          parents: ["g"],
          message: "feat: after (#30)",
          committer: "web-flow",
          committedAt: "2026-10-27T01:00:00Z",
        },
      ],
      ["g", { parents: ["f"], message: "feat: in (#11)", committer: "web-flow", committedAt: AT }],
      [
        "f",
        {
          parents: [],
          message: "Merge pull request #9 from a/b",
          committer: "web-flow",
          committedAt: AT,
        },
      ],
    ]);
    expect(countFirstParentMerges("h", c, UNTIL)).toBe(2);
  });
});

describe("the GitHub reads", () => {
  it("fetches the conductor's jobs for the attempt being written, then that job's log", async () => {
    const urls: string[] = [];
    const fetch = (async (url: string) => {
      urls.push(url);
      if (url.includes("/jobs?"))
        return new Response(JSON.stringify({ jobs: [{ id: 77, name: "conduct" }] }));
      return new Response("log text");
    }) as unknown as typeof globalThis.fetch;
    const text = await githubReads(fetch, "t", "o/r").conductorLog(9001, 2);
    expect(text).toBe("log text");
    expect(urls).toEqual([
      "https://api.github.com/repos/o/r/actions/runs/9001/attempts/2/jobs?per_page=10",
      "https://api.github.com/repos/o/r/actions/jobs/77/logs",
    ]);
  });
});

describe("the merge count's GitHub read", () => {
  it("lists main with no until, and counts the web-flow squashes committed by the cut-off", async () => {
    const urls: string[] = [];
    const list = [
      {
        sha: "h",
        parents: [{ sha: "g" }],
        commit: { message: "feat: later (#30)", committer: { date: "2026-10-27T01:00:00Z" } },
        committer: { login: "web-flow" },
      },
      {
        sha: "g",
        parents: [{ sha: "f" }],
        commit: { message: "feat: squash (#11)", committer: { date: "2026-10-26T12:00:00Z" } },
        committer: { login: "web-flow" },
      },
      {
        sha: "f",
        parents: [],
        commit: { message: "fix: direct (#10)", committer: { date: "2026-10-26T10:00:00Z" } },
        committer: { login: "tucksravin" },
      },
    ];
    const fetch = (async (url: string) => {
      urls.push(url);
      return new Response(JSON.stringify(list));
    }) as unknown as typeof globalThis.fetch;
    const n = await githubReads(fetch, "t", "o/r").mergesSince(
      "2026-10-26T00:00:00Z",
      "2026-10-27T00:00:00.000Z",
    );
    expect(urls).toHaveLength(1);
    expect(urls[0]).toContain("since=");
    expect(urls[0]).not.toContain("until=");
    expect(n).toBe(1);
  });
});

/** P1-87 PR 6: the `traffic` block. A reader is injected like `github` and `cockpit`. */
describe("the traffic block", () => {
  const TRAFFIC = {
    visits: {
      value: {
        current: 41,
        previous: 37,
        currentWindow: { startDate: "2026-10-18", endDate: "2026-10-25" },
        previousWindow: { startDate: "2026-09-18", endDate: "2026-10-17" },
        sitesRead: 1,
        sitesWithProperty: 1,
        daily: [],
      },
    },
    search: { value: null, reason: "no site read" },
    sites: [],
  } as unknown as TrafficCounts;

  it("the written row carries traffic from the injected reader", async () => {
    await writeFleetDaily({
      db,
      github: github({}, { [NIGHT_RUN.id]: FULL_LOG }),
      run: NIGHT_RUN,
      planned: PLANNED,
      cockpit: async () => MODEL,
      traffic: async () => TRAFFIC,
      now: new Date("2026-10-26T08:20:00Z"),
    });
    expect((await only()).traffic).toEqual({ value: TRAFFIC });
  });

  it("a reader that throws makes traffic unmeasured with its reason, and the rest is written", async () => {
    await writeFleetDaily({
      db,
      github: github({}, { [NIGHT_RUN.id]: FULL_LOG }),
      run: NIGHT_RUN,
      planned: PLANNED,
      cockpit: async () => MODEL,
      traffic: async () => {
        throw new Error("GA exploded");
      },
      now: new Date("2026-10-26T08:20:00Z"),
    });
    const c = await only();
    expect(c.traffic).toEqual({ value: null, reason: "traffic: GA exploded" });
    expect(c.leads.value).not.toBeNull();
    expect(Object.keys(c.steps)).toHaveLength(PLANNED.length);
  });

  it("an --only merge keeps the stored traffic", async () => {
    await writeFleetDaily({
      db,
      github: github({}, { [NIGHT_RUN.id]: FULL_LOG }),
      run: NIGHT_RUN,
      planned: PLANNED,
      cockpit: async () => MODEL,
      traffic: async () => TRAFFIC,
      now: new Date("2026-10-26T08:20:00Z"),
    });
    const onlyRun = {
      id: 201,
      attempt: 1,
      event: "workflow_dispatch",
      createdAt: "2026-10-26T16:51:00Z",
      startedAt: "2026-10-26T16:51:10Z",
      conclusion: "success",
      headBranch: "main",
    };
    const out = await writeFleetDaily({
      db,
      github: github({}, { 201: ONLY_SMOKE_LOG }),
      run: onlyRun,
      planned: PLANNED,
      cockpit: async () => MODEL,
      traffic: async () => {
        throw new Error("should not be read on a merge");
      },
      now: new Date("2026-10-26T17:00:00Z"),
    });
    expect(out.action).toBe("merged");
    expect((await only()).traffic).toEqual({ value: TRAFFIC });
  });
});

/** #1769 item 5: the workflow's close step reads this one output line. */
describe("the step output the row-failure issue's close step reads", () => {
  it("says wrote=yes when a row was written or merged, and wrote=no when the run wrote nothing", () => {
    expect(rowOutputLine({ action: "wrote", night: "2026-10-25" })).toBe("wrote=yes\n");
    expect(rowOutputLine({ action: "merged", night: "2026-10-25" })).toBe("wrote=yes\n");
    expect(rowOutputLine({ action: "none", why: "the conductor dispatched nothing" })).toBe(
      "wrote=no\n",
    );
  });
});

/** Review round 1: a run cut before its summary never replaces a night's row, and a step it
 *  only started never overwrites a finished one. */
describe("a run cut before its summary", () => {
  const CUT = {
    ...NIGHT_RUN,
    id: 9020,
    attempt: 1,
    createdAt: "2026-10-26T08:40:41Z",
    startedAt: "2026-10-26T08:40:45Z",
  };
  const planOnly = `${ts}##[group]Run node scripts/nightly-conductor.mjs --ref main\n${ts}NIGHTLY_CONDUCTOR_PLAN total=8`;

  it("a full plan with only its plan line never replaces the night's row, and lands no step", async () => {
    await write(NIGHT_RUN, FULL_LOG);
    const before = (await only()).steps;
    const out = await write(CUT, planOnly);
    expect(out.action).toBe("none");
    expect((await only()).steps).toEqual(before);
  });

  it("a --force run cut after one dispatch never overwrites a step the night finished", async () => {
    await write(NIGHT_RUN, FULL_LOG);
    const cut = withPlanOnlyDispatch();
    const out = await write({ ...CUT, id: 9021 }, cut);
    expect(out.action).toBe("none");
    const c = await only();
    expect(c.steps["fleet-db-backup.yml"]).toEqual({
      outcome: "completed",
      runId: 101,
      conclusion: "success",
    });
    expect(c.steps["fleet-smoke.yml"]).toEqual({
      outcome: "completed",
      runId: 106,
      conclusion: "failure",
    });
  });

  it("an --only run cut after its plan line writes nothing", async () => {
    await write(NIGHT_RUN, FULL_LOG);
    const before = await rows();
    const out = await write(
      { ...CUT, id: 9022, createdAt: "2026-10-26T16:51:00Z", startedAt: "2026-10-26T16:51:05Z" },
      `${ts}NIGHTLY_CONDUCTOR_PLAN total=1`,
    );
    expect(out.action).toBe("none");
    expect(await rows()).toEqual(before);
  });

  it.each([3, 8])(
    "a guard run cut after %i skips writes nothing when the night has no row",
    async (n) => {
      const cut = logOf(
        [
          "NIGHTLY_CONDUCTOR_PLAN total=8",
          ...PLANNED.slice(0, n).map(
            (f, i) =>
              `NIGHTLY ${f} skipped: run ${101 + i} (created 2026-10-26T06:07:13Z) was dispatched by the conductor this night (since 2026-10-26T06:07:00Z)`,
          ),
        ],
        "",
      );
      const out = await write({ ...CUT, id: 9024, event: "schedule" }, cut);
      expect(out.action).toBe("none");
      expect(await rows()).toEqual([]);
    },
  );

  it("a run cut after skips and one dispatch is still written when the night has no row", async () => {
    const cut = logOf(
      [
        "NIGHTLY_CONDUCTOR_PLAN total=8",
        "NIGHTLY fleet-db-backup.yml skipped: run 101 (created 2026-10-26T06:07:13Z) was dispatched by the conductor this night (since 2026-10-26T06:07:00Z)",
        "NIGHTLY fleet-prismic-drift.yml dispatched run=502 at=2026-10-26T08:40:50Z",
      ],
      "",
    );
    const out = await write({ ...CUT, id: 9025, event: "schedule" }, cut);
    expect(out).toEqual({ action: "wrote", night: "2026-10-25" });
    expect((await only()).steps["fleet-prismic-drift.yml"]).toEqual({
      outcome: "running",
      runId: 502,
      conclusion: null,
    });
  });

  it("a guard run cut after three skips writes nothing, and leaves the night as it was", async () => {
    await write(NIGHT_RUN, FULL_LOG);
    const before = await rows();
    const cut = logOf(
      [
        "NIGHTLY_CONDUCTOR_PLAN total=8",
        ...PLANNED.slice(0, 3).map(
          (f, i) =>
            `NIGHTLY ${f} skipped: run ${101 + i} (created 2026-10-26T06:07:13Z) was dispatched by the conductor this night (since 2026-10-26T06:07:00Z)`,
        ),
      ],
      "",
    ).replace(/\n[^\n]*NIGHTLY_CONDUCTOR_SUMMARY[^\n]*$/, "");
    const out = await write(
      {
        ...CUT,
        id: 9023,
        event: "schedule",
        createdAt: "2026-10-26T07:19:00Z",
        startedAt: "2026-10-26T07:19:02Z",
      },
      cut,
    );
    expect(out.action).toBe("none");
    expect(await rows()).toEqual(before);
  });
});

/** FULL_LOG's first dispatch, then cut: the plan line, one dispatch, no conclusion, no summary. */
function withPlanOnlyDispatch(): string {
  return logOf(
    [
      "NIGHTLY_CONDUCTOR_PLAN total=8",
      "NIGHTLY fleet-db-backup.yml dispatched run=501 at=2026-10-26T08:40:50Z",
    ],
    "",
  ).replace(/\n[^\n]*NIGHTLY_CONDUCTOR_SUMMARY[^\n]*$/, "");
}

describe("the skipped count and the row output, which the workflow and the cut-run rule read", () => {
  it("counts a cut log's skipped steps when there is no summary, and the summary's count otherwise", () => {
    const cut = parseConductorLog(
      [
        "NIGHTLY_CONDUCTOR_PLAN total=8",
        ...PLANNED.slice(0, 3).map(
          (f, i) =>
            `${ts}NIGHTLY ${f} skipped: run ${101 + i} (created 2026-10-26T06:07:13Z) was dispatched by the conductor this night (since 2026-10-26T06:07:00Z)`,
        ),
      ].join("\n"),
    );
    expect(skippedCount(cut)).toBe(3);
    expect(skippedCount(parseConductorLog(SKIP_LOG))).toBe(8);
  });

  it("appends wrote=yes or wrote=no to the output file the workflow gave, and nothing without one", () => {
    const dir = mkdtempSync(join(tmpdir(), "row-output-"));
    const file = join(dir, "out.txt");
    appendRowOutput(file, { action: "wrote", night: "2026-10-25" });
    appendRowOutput(file, { action: "none", why: "x" });
    expect(readFileSync(file, "utf-8")).toBe("wrote=yes\nwrote=no\n");
    appendRowOutput(undefined, { action: "wrote", night: "2026-10-25" });
    expect(existsSync(join(dir, "undefined"))).toBe(false);
  });

  it("the script hands its outcome to that output file, so the close step can read it", () => {
    const src = readFileSync(join(__dirname, "../../scripts/fleet-daily.mts"), "utf-8");
    expect(src).toMatch(/appendRowOutput\(process\.env\.GITHUB_OUTPUT, out\);/);
  });
});
