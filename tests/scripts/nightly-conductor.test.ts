import { describe, it, expect } from "vitest";
import { readFile } from "node:fs/promises";
import yaml from "js-yaml";
import {
  CLOCK_UTC,
  CONDUCTOR,
  DISPATCHER,
  NIGHTLIES,
  POLL_SECONDS,
  FETCH_TIMEOUT_MS,
  conduct,
  envOptions,
  nightStart,
  outputLines,
  parseArgs,
  parseOnly,
  type FetchLike,
} from "../../scripts/nightly-conductor.mjs";
import { workflowPath } from "../build/_helpers/workflow-source.js";

const T0 = Date.parse("2026-10-09T09:07:00Z");
const HOUR = 3600_000;
const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

type Run = {
  id: number;
  file: string;
  created_at: string;
  event: string;
  head_branch: string;
  triggering_actor: { login: string };
  // A fallback's conduct log; unset reads as an empty log, `unreadable` as a failed read.
  log?: string;
  unreadable?: boolean;
  // The name of the job in the run's jobs listing; unset reads as `conduct`.
  jobName?: string;
};

function fakeGitHub(
  opts: {
    prior?: Omit<Run, "id">[];
    pollsToComplete?: Record<string, number>;
    failDispatch?: string[];
    failPollOnce?: string[];
    conclusion?: string;
    conclusions?: Record<string, string>;
    start?: number;
  } = {},
) {
  let now = opts.start ?? T0;
  const calls: string[] = [];
  const bodies: Record<string, unknown>[] = [];
  const sleeps: number[] = [];
  const listed: Run[] = (opts.prior ?? []).map((r, i) => ({ ...r, id: 500 + i }));
  const polls = new Map<number, number>();
  const failedOnce = new Set<number>();
  let nextId = 1000;
  const fetch: FetchLike = async (url, init) => {
    const u = new URL(url);
    const path = u.pathname.replace("/repos/reddoorla/reddoor-maintenance/", "");
    calls.push(`${init.method} ${path}`);
    expect(init.signal).toBeInstanceOf(AbortSignal);
    const reply = (status: number, body?: unknown) => ({
      ok: status < 300,
      status,
      text: async () => (body === undefined ? "" : JSON.stringify(body)),
    });
    const list = /^actions\/workflows\/([^/]+)\/runs$/.exec(path);
    if (init.method === "GET" && list) {
      const q = u.searchParams;
      const since = Date.parse((q.get("created") ?? "").replace(/^>=/, ""));
      return reply(200, {
        workflow_runs: listed.filter(
          (r) =>
            r.file === list[1] &&
            (!q.get("event") || r.event === q.get("event")) &&
            (!q.get("branch") || r.head_branch === q.get("branch")) &&
            Date.parse(r.created_at) >= since &&
            Date.parse(r.created_at) <= now,
        ),
      });
    }
    const dispatch = /^actions\/workflows\/([^/]+)\/dispatches$/.exec(path);
    if (init.method === "POST" && dispatch) {
      const file = dispatch[1] ?? "";
      const body = JSON.parse(init.body ?? "{}") as Record<string, unknown>;
      bodies.push({ file, ...body });
      if (opts.failDispatch?.includes(file)) return reply(422, { message: "nope" });
      const id = nextId++;
      listed.push({
        id,
        file,
        created_at: iso(now),
        event: "workflow_dispatch",
        head_branch: String(body.ref),
        triggering_actor: { login: DISPATCHER },
      });
      polls.set(id, 0);
      return body.return_run_details === true ? reply(200, { workflow_run_id: id }) : reply(204);
    }
    const jobs = /^actions\/runs\/(\d+)\/jobs$/.exec(path);
    if (init.method === "GET" && jobs) {
      const id = Number(jobs[1]);
      const run = listed.find((r) => r.id === id);
      if (!run) return reply(404, { message: "no such run" });
      return reply(200, { jobs: [{ id: id + 100_000, name: run.jobName ?? "conduct" }] });
    }
    const logs = /^actions\/jobs\/(\d+)\/logs$/.exec(path);
    if (init.method === "GET" && logs) {
      const run = listed.find((r) => r.id === Number(logs[1]) - 100_000);
      if (!run) return reply(410, { message: "gone" });
      if (run.unreadable)
        return {
          ok: false,
          status: 404,
          text: async () => '<?xml version="1.0"?>\n<Error>\n  <Code>NoSuchKey</Code>\n</Error>',
        };
      return { ok: true, status: 200, text: async () => run.log ?? "" };
    }
    const get = /^actions\/runs\/(\d+)$/.exec(path);
    if (init.method === "GET" && get) {
      const id = Number(get[1]);
      const run = listed.find((r) => r.id === id)!;
      if (opts.failPollOnce?.includes(run.file) && !failedOnce.has(id)) {
        failedOnce.add(id);
        return reply(502, { message: "bad gateway" });
      }
      polls.set(id, (polls.get(id) ?? 0) + 1);
      const need = opts.pollsToComplete?.[run.file] ?? 2;
      return reply(
        200,
        polls.get(id)! >= need
          ? {
              status: "completed",
              conclusion: opts.conclusions?.[run.file] ?? opts.conclusion ?? "success",
            }
          : { status: "in_progress", conclusion: null },
      );
    }
    return reply(404, { message: `unexpected ${init.method} ${path}` });
  };
  const sleep = async (ms: number) => {
    sleeps.push(ms);
    now += ms;
  };
  return { fetch, sleep, now: () => now, calls, bodies, sleeps };
}

async function run(
  gh: ReturnType<typeof fakeGitHub>,
  extra: Partial<{
    only: string[];
    force: boolean;
    ref: string;
    event: string;
    runId: string;
  }> = {},
) {
  const lines: string[] = [];
  const r = await conduct({
    fetch: gh.fetch,
    token: "t",
    repo: "reddoorla/reddoor-maintenance",
    only: [],
    ref: "main",
    force: false,
    event: "workflow_dispatch",
    now: gh.now,
    sleep: gh.sleep,
    log: (l) => lines.push(l),
    ...extra,
  });
  return { ...r, lines };
}

const dispatched = (gh: ReturnType<typeof fakeGitHub>) => gh.bodies.map((b) => b.file);
const ALL = NIGHTLIES.map((n) => n.file);
const conductedRun = (file: string, created: number, over: Partial<Run> = {}) => ({
  file,
  created_at: iso(created),
  event: "workflow_dispatch",
  head_branch: "main",
  triggering_actor: { login: DISPATCHER },
  ...over,
});
// The clock's own run of the conductor for a night (#2326: a fallback checks the night
// before its own, so a fixture for a quiet night needs the clock run that night had).
const clockRunAt = (created: string) =>
  conductedRun(CONDUCTOR, Date.parse(created), { triggering_actor: { login: "tucksravin" } });
// The eight nightlies a clock pass dispatched on the night that starts at 06:07Z on `day`.
const passOn = (day: string) =>
  ALL.map((f, i) => conductedRun(f, Date.parse(`${day}T06:07:20Z`) + i * 10 * 60_000));
// A fallback run of the conductor on main, with the conduct log it wrote.
const fallbackRun = (created: string, log = "", over: Partial<Run> = {}) => ({
  file: CONDUCTOR,
  created_at: created,
  event: "schedule",
  head_branch: "main",
  triggering_actor: { login: DISPATCHER },
  log,
  ...over,
});

describe("nightly-conductor — the order and the waits", () => {
  it("dispatches every nightly in order, each only after the one before it completed", async () => {
    const gh = fakeGitHub();
    const r = await run(gh);
    expect(r.code).toBe(0);
    expect(dispatched(gh)).toEqual(ALL);
    const posts = gh.calls.map((c, i) => [c, i] as const).filter(([c]) => c.startsWith("POST "));
    for (let k = 1; k < posts.length; k++) {
      const between = gh.calls.slice(posts[k - 1]![1] + 1, posts[k]![1]);
      expect(between.filter((c) => c.startsWith("GET actions/runs/")).length).toBe(2);
    }
    expect(gh.sleeps.every((ms) => ms === POLL_SECONDS * 1000)).toBe(true);
    expect(POLL_SECONDS).toBe(30);
    expect(r.lines.at(-1)).toBe(
      `NIGHTLY_CONDUCTOR_SUMMARY dispatched=${ALL.length} completed=${ALL.length} wait_exceeded=0 skipped=0 dispatch_failed=0 total=${ALL.length}`,
    );
  });

  it("asks for the run id, dispatches on the given ref, and drafts daily-reports without sending", async () => {
    const gh = fakeGitHub();
    await run(gh);
    for (const b of gh.bodies) {
      const { file, ...rest } = b;
      expect(rest).toEqual(
        file === "daily-reports.yml"
          ? { ref: "main", inputs: { mode: "draft" }, return_run_details: true }
          : { ref: "main", return_run_details: true },
      );
    }
  });

  it("conducts these eight, in this order", () => {
    expect(ALL).toEqual([
      "fleet-db-backup.yml",
      "fleet-prismic-drift.yml",
      "fleet-prismic-sync.yml",
      "fleet-security.yml",
      "fleet-lighthouse.yml",
      "fleet-smoke.yml",
      "fleet-form-e2e.yml",
      "daily-reports.yml",
    ]);
  });

  it("dispatches the Prismic pull-sync only after the drift sweep's run completes", async () => {
    const gh = fakeGitHub({ pollsToComplete: { "fleet-prismic-drift.yml": 5 } });
    const r = await run(gh);
    const drift = gh.calls.findIndex((c) => c.includes("fleet-prismic-drift.yml/dispatches"));
    const sync = gh.calls.findIndex((c) => c.includes("fleet-prismic-sync.yml/dispatches"));
    expect(drift).toBeGreaterThanOrEqual(0);
    expect(sync).toBeGreaterThan(drift);
    expect(
      gh.calls.slice(drift + 1, sync).filter((c) => c.startsWith("GET actions/runs/")),
    ).toHaveLength(5);
    expect(r.results.find((x) => x.file === "fleet-prismic-drift.yml")!.outcome).toBe("completed");
    expect(r.lines.at(-1)).toMatch(/ total=8$/);
  });

  it("dispatches the Prismic pull-sync once the drift sweep's whole wait has run out, not before", async () => {
    const gh = fakeGitHub({ pollsToComplete: { "fleet-prismic-drift.yml": 10_000 } });
    const r = await run(gh);
    const wait = NIGHTLIES.find((n) => n.file === "fleet-prismic-drift.yml")!.waitMinutes;
    const drift = gh.calls.findIndex((c) => c.includes("fleet-prismic-drift.yml/dispatches"));
    const sync = gh.calls.findIndex((c) => c.includes("fleet-prismic-sync.yml/dispatches"));
    expect(
      gh.calls.slice(drift + 1, sync).filter((c) => c.startsWith("GET actions/runs/")),
    ).toHaveLength((wait * 60) / POLL_SECONDS + 1);
    expect(r.results.find((x) => x.file === "fleet-prismic-drift.yml")!.outcome).toBe(
      "wait-exceeded",
    );
    expect(r.results.find((x) => x.file === "fleet-prismic-sync.yml")!.outcome).toBe("completed");
  });

  it("gives the Prismic pull-sync a wait well above its slowest run so far (2m34s)", () => {
    expect(
      NIGHTLIES.find((n) => n.file === "fleet-prismic-sync.yml")!.waitMinutes,
    ).toBeGreaterThanOrEqual(10);
  });

  it("reports a failed pull-sync as failed, and still runs the nightlies after it", async () => {
    const gh = fakeGitHub({ conclusions: { "fleet-prismic-sync.yml": "failure" } });
    const r = await run(gh);
    expect(r.code).toBe(0);
    expect(dispatched(gh)).toEqual(ALL);
    expect(r.results.find((x) => x.file === "fleet-prismic-sync.yml")!.conclusion).toBe("failure");
    expect(r.lines.filter((l) => l.includes("conclusion=failure"))).toEqual([
      expect.stringMatching(/^NIGHTLY fleet-prismic-sync\.yml run=\d+ conclusion=failure /),
    ]);
  });

  it("daily-reports drafts last, after every evidence sweep it reads", () => {
    expect(ALL.at(-1)).toBe("daily-reports.yml");
    for (const f of [
      "fleet-security.yml",
      "fleet-lighthouse.yml",
      "fleet-smoke.yml",
      "fleet-form-e2e.yml",
    ])
      expect(ALL.indexOf(f)).toBeLessThan(ALL.indexOf("daily-reports.yml"));
  });

  it("waits out a slow nightly's whole budget, no less and not a poll more, then moves on", async () => {
    const gh = fakeGitHub({ pollsToComplete: { "fleet-lighthouse.yml": 10_000 } });
    const r = await run(gh);
    expect(r.code).toBe(0);
    expect(dispatched(gh)).toEqual(ALL);
    expect(r.results.find((x) => x.file === "fleet-lighthouse.yml")!.outcome).toBe("wait-exceeded");
    const lh = NIGHTLIES.find((n) => n.file === "fleet-lighthouse.yml")!;
    const i = gh.calls.findIndex((c) => c.includes("fleet-lighthouse.yml/dispatches"));
    const j = gh.calls.findIndex((c) => c.includes("fleet-smoke.yml/runs"));
    const polled = gh.calls.slice(i, j).filter((c) => c.startsWith("GET actions/runs/")).length;
    expect(polled).toBe((lh.waitMinutes * 60) / POLL_SECONDS + 1);
  });

  it("one failed poll is retried, not fatal", async () => {
    const gh = fakeGitHub({ failPollOnce: ["fleet-security.yml"] });
    const r = await run(gh);
    expect(r.code).toBe(0);
    expect(r.results.find((x) => x.file === "fleet-security.yml")!.outcome).toBe("completed");
    expect(r.lines.some((l) => /fleet-security\.yml poll error=.*502/.test(l))).toBe(true);
  });

  it("a red nightly is reported and the rest still run", async () => {
    const gh = fakeGitHub({ conclusion: "failure" });
    const r = await run(gh);
    expect(r.code).toBe(0);
    expect(r.lines.filter((l) => l.includes("conclusion=failure"))).toHaveLength(ALL.length);
  });

  it("a failed dispatch fails the run but does not stop the others", async () => {
    const gh = fakeGitHub({ failDispatch: ["fleet-security.yml"] });
    const r = await run(gh);
    expect(r.code).toBe(1);
    expect(dispatched(gh)).toEqual(ALL);
    expect(r.lines.at(-1)).toContain("dispatch_failed=1");
  });
});

describe("nightly-conductor — each nightly at most once a day", () => {
  it("the night starts at the clock's 06:07Z: a run from 06:07:00Z counts, one from 06:06:59Z or 05:30Z does not", async () => {
    expect(nightStart(Date.parse("2026-10-09T06:07:00Z"))).toBe(Date.parse("2026-10-09T06:07:00Z"));
    expect(nightStart(Date.parse("2026-10-09T06:06:59Z"))).toBe(Date.parse("2026-10-08T06:07:00Z"));
    expect(nightStart(Date.parse("2026-10-10T05:59:00Z"))).toBe(Date.parse("2026-10-09T06:07:00Z"));
    const gh = fakeGitHub({
      start: Date.parse("2026-10-09T06:07:08Z"),
      prior: [
        conductedRun("fleet-db-backup.yml", Date.parse("2026-10-09T06:07:00Z")),
        conductedRun("fleet-prismic-drift.yml", Date.parse("2026-10-09T06:06:59Z")),
        conductedRun("fleet-prismic-sync.yml", Date.parse("2026-10-09T05:30:00Z")),
      ],
    });
    const r = await run(gh);
    expect(dispatched(gh)).toEqual(ALL.filter((f) => f !== "fleet-db-backup.yml"));
    expect(r.results.find((x) => x.file === "fleet-db-backup.yml")!.outcome).toBe("skipped");
  });

  it("a run from 06:07Z still counts at 05:59Z the next morning, nearly 24 h later", async () => {
    const gh = fakeGitHub({
      start: Date.parse("2026-10-10T05:59:00Z"),
      prior: [conductedRun("fleet-db-backup.yml", Date.parse("2026-10-09T06:07:10Z"))],
    });
    await run(gh);
    expect(dispatched(gh)).toEqual(ALL.filter((f) => f !== "fleet-db-backup.yml"));
  });

  it("a second fire the same morning dispatches nothing, and says it skipped everything", async () => {
    const gh = fakeGitHub();
    await run(gh);
    const again = await run(gh);
    expect(dispatched(gh)).toEqual(ALL);
    expect(again.skipped).toBe(true);
    expect(again.code).toBe(0);
  });

  it("after a pass with one failed dispatch, the next fire dispatches only that one", async () => {
    const first = fakeGitHub({ failDispatch: ["fleet-security.yml"] });
    await run(first);
    const gh = fakeGitHub({
      prior: first.bodies
        .filter((b) => b.file !== "fleet-security.yml")
        .map((b) => conductedRun(String(b.file), T0)),
      start: T0 + 3 * HOUR,
    });
    const r = await run(gh);
    expect(dispatched(gh)).toEqual(["fleet-security.yml"]);
    expect(r.skipped).toBe(false);
  });

  it("the fallback cron after a conducted night dispatches the pull-sync no second time", async () => {
    const gh = fakeGitHub({
      start: Date.parse("2026-10-09T09:00:00Z"),
      prior: [
        clockRunAt("2026-10-08T06:07:08Z"),
        ...passOn("2026-10-08"),
        ...passOn("2026-10-07"),
        ...passOn("2026-10-06"),
        ...ALL.map((f) => conductedRun(f, Date.parse("2026-10-09T06:10:00Z"))),
      ],
    });
    const r = await run(gh, { event: "schedule" });
    expect(dispatched(gh)).toEqual([]);
    expect(r.results.find((x) => x.file === "fleet-prismic-sync.yml")!.outcome).toBe("skipped");
    expect(r.lines).toContain(
      "NIGHTLY_CONDUCTOR_SUMMARY dispatched=0 completed=0 wait_exceeded=0 skipped=8 dispatch_failed=0 total=8",
    );
    expect(r.clockMissed).toBe(false);
  });

  it("a partial --only run suppresses only what it ran", async () => {
    const gh = fakeGitHub({ prior: [conductedRun("fleet-smoke.yml", T0 - HOUR)] });
    await run(gh);
    expect(dispatched(gh)).toEqual(ALL.filter((f) => f !== "fleet-smoke.yml"));
  });

  it("runs on a branch, by a person, or on a schedule do not count as conducted", async () => {
    const gh = fakeGitHub({
      prior: [
        conductedRun("fleet-db-backup.yml", T0 - HOUR, { head_branch: "claude/x" }),
        conductedRun("fleet-security.yml", T0 - HOUR, {
          triggering_actor: { login: "tucksravin" },
        }),
        conductedRun("fleet-smoke.yml", T0 - HOUR, { event: "schedule" }),
      ],
    });
    await run(gh);
    expect(dispatched(gh)).toEqual(ALL);
  });

  it("a conductor on a branch dispatches every nightly, the pull-sync included, on that branch", async () => {
    const gh = fakeGitHub();
    await run(gh, { ref: "claude/x" });
    expect(dispatched(gh)).toEqual(ALL);
    expect(gh.bodies.map((b) => b.ref)).toEqual(ALL.map(() => "claude/x"));
  });

  it("a conductor on a branch never consults main's guard", async () => {
    const gh = fakeGitHub({ prior: ALL.map((f) => conductedRun(f, T0 - HOUR)) });
    await run(gh, { ref: "claude/x", only: ["fleet-smoke.yml"] });
    expect(dispatched(gh)).toEqual(["fleet-smoke.yml"]);
    expect(gh.bodies[0]!.ref).toBe("claude/x");
  });

  it("--force dispatches what the guard would skip", async () => {
    const gh = fakeGitHub({ prior: ALL.map((f) => conductedRun(f, T0 - HOUR)) });
    await run(gh, { force: true, only: ["fleet-smoke.yml"] });
    expect(dispatched(gh)).toEqual(["fleet-smoke.yml"]);
  });
});

describe("nightly-conductor — one pass per night, replaying 12-01 to 12-03 (P1-138)", () => {
  const at = (t: string) => Date.parse(t);
  const MIN = 60_000;
  // The eight nightlies a pass dispatched, ten minutes apart from its first dispatch.
  const pass = (first: string) => ALL.map((f, i) => conductedRun(f, at(first) + i * 10 * MIN));
  const clockRun = (created: string, over: Partial<Run> = {}) =>
    conductedRun(CONDUCTOR, at(created), {
      triggering_actor: { login: "tucksravin" },
      ...over,
    });
  const summary = (skipped: number) =>
    `NIGHTLY_CONDUCTOR_SUMMARY dispatched=${ALL.length - skipped} completed=${ALL.length - skipped} wait_exceeded=0 skipped=${skipped} dispatch_failed=0 total=${ALL.length}`;

  it("12-01: the fallback that started 13 h 14 min after the clock skips the night the clock ran, and raises no clock-missed", async () => {
    const gh = fakeGitHub({
      start: at("2026-12-01T19:20:57Z"),
      prior: [
        clockRun("2026-12-01T06:07:09Z"),
        ...pass("2026-12-01T06:07:20Z"),
        clockRun("2026-11-30T06:07:10Z"),
        ...passOn("2026-11-30"),
        ...passOn("2026-11-29"),
        ...passOn("2026-11-28"),
      ],
    });
    const r = await run(gh, { event: "schedule" });
    expect(dispatched(gh)).toEqual([]);
    expect(r.lines).toContain(summary(8));
    expect(r.lines[0]).toBe("NIGHTLY_CONDUCTOR_PLAN total=8");
    expect(r.lines[1]).toBe(
      "NIGHTLY fleet-db-backup.yml skipped: run 501 (created 2026-12-01T06:07:20Z) was dispatched by the conductor this night (since 2026-12-01T06:07:00Z)",
    );
    expect(r.clockMissed).toBe(false);
    expect(r.code).toBe(0);
  });

  it("12-02: the clock dispatches all 8, not skipped by the 12-01 fallback's afternoon runs", async () => {
    const gh = fakeGitHub({
      start: at("2026-12-02T06:07:08Z"),
      prior: [
        clockRun("2026-12-01T06:07:09Z"),
        ...pass("2026-12-01T06:07:20Z"),
        clockRun("2026-12-01T19:20:57Z", { event: "schedule" }),
        ...pass("2026-12-01T19:21:05Z"),
      ],
    });
    const r = await run(gh);
    expect(dispatched(gh)).toEqual(ALL);
    expect(r.lines.at(-1)).toBe(summary(0));
  });

  it("night of 12-02: the fallback that started 22 h 14 min late skips what the 12-02 clock ran", async () => {
    const gh = fakeGitHub({
      start: at("2026-12-03T00:31:33Z"),
      prior: [
        clockRun("2026-12-01T06:07:09Z"),
        ...passOn("2026-12-01"),
        ...passOn("2026-11-30"),
        ...passOn("2026-11-29"),
        clockRun("2026-12-02T06:07:08Z"),
        ...pass("2026-12-02T06:07:20Z"),
      ],
    });
    const r = await run(gh, { event: "schedule" });
    expect(dispatched(gh)).toEqual([]);
    expect(r.lines).toContain(summary(8));
    expect(r.clockMissed).toBe(false);
  });

  it("12-03: the clock dispatches all 8 although the late fallback ran them at 00:31Z to 02:11Z", async () => {
    const gh = fakeGitHub({
      start: at("2026-12-03T06:07:08Z"),
      prior: [
        clockRun("2026-12-02T06:07:08Z"),
        clockRun("2026-12-03T00:31:33Z", { event: "schedule" }),
        ...pass("2026-12-03T00:31:40Z"),
      ],
    });
    const r = await run(gh);
    expect(dispatched(gh)).toEqual(ALL);
    expect(r.lines.at(-1)).toBe(summary(0));
  });

  it("clock-missed needs no clock run that night: on 12-01's timings, a fallback that must dispatch all 8 after a clock run whose dispatches all failed raises nothing", async () => {
    const gh = fakeGitHub({
      start: at("2026-12-01T19:20:57Z"),
      prior: [
        clockRun("2026-11-30T06:07:10Z"),
        ...passOn("2026-11-30"),
        ...passOn("2026-11-29"),
        ...passOn("2026-11-28"),
        clockRun("2026-12-01T06:07:09Z"),
      ],
    });
    const r = await run(gh, { event: "schedule" });
    expect(dispatched(gh)).toEqual(ALL);
    expect(r.lines.some((l) => l.includes("clock-missed"))).toBe(false);
    expect(r.clockMissed).toBe(false);
    expect(r.code).toBe(0);
  });

  it("with no clock run that night, the same fallback raises clock-missed; a clock run from the night before, on a branch, or by schedule does not count", async () => {
    const gh = fakeGitHub({
      start: at("2026-12-01T19:20:57Z"),
      prior: [
        clockRun("2026-11-30T06:07:10Z"),
        clockRun("2026-12-01T06:07:09Z", { head_branch: "claude/x" }),
        clockRun("2026-12-01T11:38:35Z", { event: "schedule" }),
      ],
    });
    const r = await run(gh, { event: "schedule" });
    expect(dispatched(gh)).toEqual(ALL);
    expect(r.lines.some((l) => l.includes("clock-missed"))).toBe(true);
    expect(r.clockMissed).toBe(true);
    expect(r.code).toBe(1);
  });
});

describe("nightly-conductor — the fallback cron says when the clock missed", () => {
  const warned = (lines: string[]) => lines.some((l) => l.includes("clock-missed"));

  it("warns when a scheduled run had to dispatch after the clock's time", async () => {
    expect(CLOCK_UTC).toBe("06:07");
    const gh = fakeGitHub({
      start: Date.parse("2026-10-09T09:30:00Z"),
      prior: [clockRunAt("2026-10-08T06:07:08Z")],
    });
    const r = await run(gh, { event: "schedule" });
    expect(warned(r.lines)).toBe(true);
    expect(r.clockMissed).toBe(true);
    expect(r.code).toBe(1);
  });

  it("a late run that re-dispatches only what the clock's pass failed to start is not a clock miss", async () => {
    const gh = fakeGitHub({
      start: Date.parse("2026-10-09T09:30:00Z"),
      prior: [
        clockRunAt("2026-10-08T06:07:08Z"),
        ...passOn("2026-10-08"),
        ...passOn("2026-10-07"),
        ...passOn("2026-10-06"),
        clockRunAt("2026-10-09T06:07:08Z"),
        ...ALL.filter((f) => f !== "fleet-smoke.yml").map((f) =>
          conductedRun(f, Date.parse("2026-10-09T06:08:00Z")),
        ),
      ],
    });
    const r = await run(gh, { event: "schedule" });
    expect(dispatched(gh)).toEqual(["fleet-smoke.yml"]);
    expect(r.clockMissed).toBe(false);
    expect(r.code).toBe(0);
  });

  it("the clock gets no grace (#2327): a fallback at 06:36Z or 06:38Z with no clock run that night is a miss", async () => {
    const at = async (t: string) =>
      warned(
        (
          await run(
            fakeGitHub({ start: Date.parse(t), prior: [clockRunAt("2026-10-08T06:07:08Z")] }),
            { event: "schedule" },
          )
        ).lines,
      );
    expect(await at("2026-10-09T06:36:00Z")).toBe(true);
    expect(await at("2026-10-09T06:38:00Z")).toBe(true);
  });

  it("does not warn when the fallback found nothing to do, or a person ran it", async () => {
    const late = fakeGitHub({
      start: Date.parse("2026-10-09T09:30:00Z"),
      prior: [
        clockRunAt("2026-10-08T06:07:08Z"),
        ...passOn("2026-10-08"),
        ...passOn("2026-10-07"),
        ...passOn("2026-10-06"),
        ...ALL.map((f) => conductedRun(f, Date.parse("2026-10-09T06:08:00Z"))),
      ],
    });
    expect(warned((await run(late, { event: "schedule" })).lines)).toBe(false);
    const byHand = fakeGitHub({ start: Date.parse("2026-10-09T09:30:00Z") });
    expect(warned((await run(byHand)).lines)).toBe(false);
  });
});

describe("nightly-conductor — clock-missed is judged by the night, whatever hour the fallback starts (P1-138)", () => {
  const warned = (lines: string[]) => lines.some((l) => l.includes("clock-missed"));

  it("a fallback at 00:31:33Z or 04:10Z with no clock run that night warns, and fails the run", async () => {
    for (const t of ["2026-12-03T00:31:33Z", "2026-10-09T04:10:00Z"]) {
      const prior = [clockRunAt("2026-10-07T06:07:08Z"), clockRunAt("2026-12-01T06:07:09Z")];
      const r = await run(fakeGitHub({ start: Date.parse(t), prior }), { event: "schedule" });
      expect(
        r.results.filter((x) => x.outcome === "completed"),
        t,
      ).toHaveLength(ALL.length);
      expect(warned(r.lines), t).toBe(true);
      expect(r.clockMissed, t).toBe(true);
      expect(r.code, t).toBe(1);
    }
  });

  it("a fallback from 05:00Z still running when the next night's clock run is created at 06:07:09Z still warns", async () => {
    const r = await run(
      fakeGitHub({
        start: Date.parse("2026-12-03T05:00:00Z"),
        // A pass of about 77 min, so the clock run exists before the check runs.
        pollsToComplete: { "fleet-smoke.yml": 90, "fleet-form-e2e.yml": 60 },
        prior: [
          clockRunAt("2026-12-01T06:07:09Z"),
          conductedRun(CONDUCTOR, Date.parse("2026-12-03T06:07:09Z"), {
            triggering_actor: { login: "tucksravin" },
          }),
        ],
      }),
      { event: "schedule" },
    );
    expect(r.results.filter((x) => x.outcome === "completed")).toHaveLength(ALL.length);
    expect(r.lines).toContain(
      "::error::NIGHTLY_CONDUCTOR clock-missed: the fallback cron dispatched 8 nightlies for the night from 2026-12-02T06:07:00Z, which had no clock run, so the Netlify clock had not run them",
    );
    expect(r.clockMissed).toBe(true);
    expect(r.code).toBe(1);
  });

  it("a fallback at 04:10Z after a night the clock ran dispatches nothing and does not warn", async () => {
    const gh = fakeGitHub({
      start: Date.parse("2026-10-09T04:10:00Z"),
      prior: [
        clockRunAt("2026-10-07T06:07:08Z"),
        ...passOn("2026-10-07"),
        ...passOn("2026-10-06"),
        ...passOn("2026-10-05"),
        conductedRun(CONDUCTOR, Date.parse("2026-10-08T06:07:08Z"), {
          triggering_actor: { login: "tucksravin" },
        }),
        ...ALL.map((f) => conductedRun(f, Date.parse("2026-10-08T06:07:20Z"))),
      ],
    });
    const r = await run(gh, { event: "schedule" });
    expect(dispatched(gh)).toEqual([]);
    expect(warned(r.lines)).toBe(false);
    expect(r.code).toBe(0);
  });
});

describe("nightly-conductor — the two alarm gaps (#2326, #2327)", () => {
  const at = (t: string) => Date.parse(t);
  const MIN = 60_000;
  const pass = (first: string) => ALL.map((f, i) => conductedRun(f, at(first) + i * 10 * MIN));
  const clockRun = (created: string) =>
    conductedRun(CONDUCTOR, at(created), { triggering_actor: { login: "tucksravin" } });
  const missLines = (lines: string[]) => lines.filter((l) => l.includes("clock-missed"));
  const checkFailed = (lines: string[]) => lines.filter((l) => l.includes("clock-check-failed"));
  // The two nights before the one each test reports on ran their pass, so only the night
  // under test can be missed.
  const EARLY = [...passOn("2026-12-02"), ...passOn("2026-12-03")];
  // Fails the listing of `file`'s runs created since `since`, `times` times, then answers.
  const failing = (
    gh: ReturnType<typeof fakeGitHub>,
    since: string,
    times: number,
    file: string = CONDUCTOR,
  ) => {
    let left = times;
    const fetch: FetchLike = async (url, init) =>
      url.includes(`/workflows/${file}/runs`) &&
      url.includes(encodeURIComponent(`>=${since}`)) &&
      left-- > 0
        ? { ok: false, status: 502, text: async () => "bad gateway" }
        : gh.fetch(url, init);
    return { ...gh, fetch };
  };

  it("#2326: the clock dead on night D and working on D+1, a fallback starting 15:17Z on D+1 reports night D and names its eight nightlies", async () => {
    const gh = fakeGitHub({
      start: at("2026-12-05T15:17:00Z"),
      prior: [...EARLY, clockRun("2026-12-05T06:07:08Z"), ...pass("2026-12-05T06:07:20Z")],
    });
    const r = await run(gh, { event: "schedule" });
    expect(dispatched(gh)).toEqual([]);
    expect(r.skipped).toBe(true);
    expect(missLines(r.lines)).toEqual([
      `::error::NIGHTLY_CONDUCTOR clock-missed: the night from 2026-12-04T06:07:00Z had no clock run, and the conductor dispatched none of its 8 nightlies (${ALL.join(", ")}); this fallback started 2026-12-05T15:17:00Z, after that night ended`,
    ]);
    expect(r.lines).toContain(
      "NIGHTLY_CONDUCTOR night-check night=2026-12-04T06:07:00Z result=missed",
    );
    expect(r.clockMissed).toBe(true);
    expect(r.code).toBe(1);
  });

  it("#2326: with the clock dead on D+1 too, the same fallback runs D+1's eight and reports both nights", async () => {
    const gh = fakeGitHub({
      start: at("2026-12-05T15:17:00Z"),
      prior: [...EARLY, clockRun("2026-12-03T06:07:08Z")],
    });
    const r = await run(gh, { event: "schedule" });
    expect(dispatched(gh)).toEqual(ALL);
    const lines = missLines(r.lines);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("for the night from 2026-12-05T06:07:00Z, which had no clock run");
    expect(lines[1]).toContain("the night from 2026-12-04T06:07:00Z had no clock run");
    expect(r.code).toBe(1);
  });

  it("#2326: a night whose own fallback ran its nightlies is not reported again the next day", async () => {
    const gh = fakeGitHub({
      start: at("2026-12-05T10:30:00Z"),
      prior: [
        ...EARLY,
        ...pass("2026-12-04T10:30:10Z"),
        clockRun("2026-12-05T06:07:08Z"),
        ...pass("2026-12-05T06:07:20Z"),
      ],
    });
    const r = await run(gh, { event: "schedule" });
    expect(dispatched(gh)).toEqual([]);
    expect(missLines(r.lines)).toEqual([]);
    expect(r.code).toBe(0);
  });

  it("#2349(a): a clock run in the night before whose eight dispatches all failed is missed, and the line says the clock run was there", async () => {
    const gh = fakeGitHub({
      start: at("2026-12-05T15:17:00Z"),
      prior: [
        ...EARLY,
        clockRun("2026-12-04T06:07:09Z"),
        clockRun("2026-12-05T06:07:08Z"),
        ...pass("2026-12-05T06:07:20Z"),
      ],
    });
    const r = await run(gh, { event: "schedule" });
    expect(missLines(r.lines)).toEqual([
      `::error::NIGHTLY_CONDUCTOR clock-missed: the night from 2026-12-04T06:07:00Z had a conductor run on main, but the conductor dispatched none of its 8 nightlies (${ALL.join(", ")}); this fallback started 2026-12-05T15:17:00Z, after that night ended`,
    ]);
    expect(r.code).toBe(1);
  });

  it("#2349(b): a person's run of the conductor with only=fleet-smoke does not clear the other seven nightlies of the night before", async () => {
    const gh = fakeGitHub({
      start: at("2026-12-05T15:17:00Z"),
      prior: [
        ...EARLY,
        conductedRun(CONDUCTOR, at("2026-12-04T12:00:00Z"), {
          triggering_actor: { login: "tucksravin" },
        }),
        conductedRun("fleet-smoke.yml", at("2026-12-04T12:00:10Z")),
        clockRun("2026-12-05T06:07:08Z"),
        ...pass("2026-12-05T06:07:20Z"),
      ],
    });
    const r = await run(gh, { event: "schedule" });
    const others = ALL.filter((f) => f !== "fleet-smoke.yml").join(", ");
    expect(missLines(r.lines)).toEqual([
      `::error::NIGHTLY_CONDUCTOR clock-missed: the night from 2026-12-04T06:07:00Z got only 1 of its 8 nightlies; the conductor never dispatched ${others}; this fallback started 2026-12-05T15:17:00Z, after that night ended`,
    ]);
    expect(r.code).toBe(1);
  });

  it("#2348: a night that got only part of a pass is reported, whatever the clock run and whichever fallback ran the rest", async () => {
    // Clock dead on 12-03 and 12-04. A fallback started 05:30Z on 12-04 dispatched three
    // nightlies in night 12-03; the other five were dispatched after 06:07Z on 12-04.
    const gh = fakeGitHub({
      start: at("2026-12-05T10:44:00Z"),
      prior: [
        ...passOn("2026-12-02"),
        ...ALL.slice(0, 3).map((f, i) =>
          conductedRun(f, at("2026-12-04T05:30:00Z") + i * 10 * MIN),
        ),
        ...ALL.slice(3).map((f, i) => conductedRun(f, at("2026-12-04T06:20:00Z") + i * 10 * MIN)),
        clockRun("2026-12-05T06:07:08Z"),
        ...pass("2026-12-05T06:07:20Z"),
      ],
    });
    const r = await run(gh, { event: "schedule" });
    expect(dispatched(gh)).toEqual([]);
    expect(r.lines).toContain(
      "::error::NIGHTLY_CONDUCTOR clock-missed: the night from 2026-12-04T06:07:00Z got only 5 of its 8 nightlies; the conductor never dispatched fleet-db-backup.yml, fleet-prismic-drift.yml, fleet-prismic-sync.yml, and that night had no clock run; this fallback started 2026-12-05T10:44:00Z, after that night ended",
    );
    expect(r.lines).toContain(
      "NIGHTLY_CONDUCTOR night-check night=2026-12-04T06:07:00Z result=missed",
    );
    expect(r.code).toBe(1);
  });

  it("#2348: a fallback that dispatches only part of its own night's pass reports the dead clock for that night", async () => {
    // Five of the eight were already dispatched on main this night, so this run dispatches three.
    const gh = fakeGitHub({
      start: at("2026-12-05T05:00:00Z"),
      prior: [
        ...passOn("2026-12-01"),
        ...passOn("2026-12-02"),
        ...passOn("2026-12-03"),
        ...ALL.slice(3).map((f, i) => conductedRun(f, at("2026-12-04T06:10:00Z") + i * 10 * MIN)),
      ],
    });
    const r = await run(gh, { event: "schedule" });
    expect(dispatched(gh)).toEqual(ALL.slice(0, 3));
    expect(missLines(r.lines)).toEqual([
      "::error::NIGHTLY_CONDUCTOR clock-missed: the fallback cron dispatched 3 nightlies for the night from 2026-12-04T06:07:00Z, which had no clock run, so the Netlify clock had not run them",
    ]);
    expect(r.clockMissed).toBe(true);
    expect(r.code).toBe(1);
  });

  it("#2347: a second fallback in the same night does not repeat a miss the first one reported", async () => {
    const history = [...EARLY, clockRun("2026-12-05T06:07:08Z"), ...pass("2026-12-05T06:07:20Z")];
    const first = await run(fakeGitHub({ start: at("2026-12-05T15:17:00Z"), prior: history }), {
      event: "schedule",
    });
    expect(missLines(first.lines)).toHaveLength(1);
    const second = fakeGitHub({
      start: at("2026-12-06T03:30:00Z"),
      prior: [...history, fallbackRun("2026-12-05T15:17:00Z", first.lines.join("\n"))],
    });
    const r = await run(second, { event: "schedule" });
    expect(dispatched(second)).toEqual([]);
    expect(missLines(r.lines)).toEqual([]);
    expect(r.code).toBe(0);
  });

  it("#2352: a night whose look-back check failed twice is judged again by the next fallback, and reported if its clock was dead", async () => {
    const history = [...EARLY, clockRun("2026-12-05T06:07:08Z"), ...pass("2026-12-05T06:07:20Z")];
    const first = fakeGitHub({ start: at("2026-12-05T10:30:00Z"), prior: history });
    const one = await run(failing(first, "2026-12-04T06:07:00Z", 2, "fleet-db-backup.yml"), {
      event: "schedule",
    });
    expect(one.lines).toContain(
      "NIGHTLY_CONDUCTOR night-check night=2026-12-04T06:07:00Z result=unknown",
    );
    expect(checkFailed(one.lines)).toHaveLength(1);
    const next = [
      ...history,
      fallbackRun("2026-12-05T10:30:00Z", one.lines.join("\n")),
      clockRun("2026-12-06T06:07:08Z"),
      ...pass("2026-12-06T06:07:20Z"),
    ];
    const two = await run(fakeGitHub({ start: at("2026-12-06T10:30:00Z"), prior: next }), {
      event: "schedule",
    });
    expect(missLines(two.lines)).toEqual([
      `::error::NIGHTLY_CONDUCTOR clock-missed: the night from 2026-12-04T06:07:00Z had no clock run, and the conductor dispatched none of its 8 nightlies (${ALL.join(", ")}); this fallback started 2026-12-06T10:30:00Z, after that night ended`,
    ]);
    expect(two.code).toBe(1);
  });

  it("#2352: the same check, judged again on a night whose clock ran and whose nightlies ran, is silent", async () => {
    const history = [
      ...EARLY,
      clockRun("2026-12-04T06:07:09Z"),
      ...pass("2026-12-04T06:07:20Z"),
      clockRun("2026-12-05T06:07:08Z"),
      ...pass("2026-12-05T06:07:20Z"),
    ];
    const one = await run(
      failing(
        fakeGitHub({ start: at("2026-12-05T10:30:00Z"), prior: history }),
        "2026-12-04T06:07:00Z",
        2,
        "fleet-db-backup.yml",
      ),
      { event: "schedule" },
    );
    expect(one.lines).toContain(
      "NIGHTLY_CONDUCTOR night-check night=2026-12-04T06:07:00Z result=unknown",
    );
    const two = await run(
      fakeGitHub({
        start: at("2026-12-06T10:30:00Z"),
        prior: [
          ...history,
          fallbackRun("2026-12-05T10:30:00Z", one.lines.join("\n")),
          clockRun("2026-12-06T06:07:08Z"),
          ...pass("2026-12-06T06:07:20Z"),
        ],
      }),
      { event: "schedule" },
    );
    expect(missLines(two.lines)).toEqual([]);
    expect(two.lines).toContain(
      "NIGHTLY_CONDUCTOR night-check night=2026-12-04T06:07:00Z result=clean",
    );
    expect(two.code).toBe(0);
  });

  it("a fallback's conduct log that cannot be read settles nothing: the night is judged again, and the failed read is said", async () => {
    const settlesClean = fallbackRun(
      "2026-12-05T10:30:00Z",
      "NIGHTLY_CONDUCTOR night-check night=2026-12-04T06:07:00Z result=clean",
    );
    const history = [...EARLY, clockRun("2026-12-05T06:07:08Z"), ...pass("2026-12-05T06:07:20Z")];
    const readable = await run(
      fakeGitHub({ start: at("2026-12-05T15:17:00Z"), prior: [...history, settlesClean] }),
      { event: "schedule" },
    );
    expect(missLines(readable.lines)).toEqual([]);
    const unreadable = await run(
      fakeGitHub({
        start: at("2026-12-05T15:17:00Z"),
        prior: [...history, { ...settlesClean, unreadable: true }],
      }),
      { event: "schedule" },
    );
    expect(unreadable.lines.filter((l) => /settled-log unreadable run=\d+ /.test(l))).toHaveLength(
      1,
    );
    expect(missLines(unreadable.lines)).toHaveLength(1);
    expect(unreadable.code).toBe(1);
  });

  it("a fallback whose log cannot be read does not show that its window was looked at, so the night two back is still judged", async () => {
    const r = await run(
      fakeGitHub({
        start: at("2026-12-05T15:17:00Z"),
        prior: [
          ...passOn("2026-12-02"),
          fallbackRun("2026-12-04T10:30:00Z", "", { unreadable: true }),
          ...passOn("2026-12-04"),
          clockRun("2026-12-05T06:07:08Z"),
          ...pass("2026-12-05T06:07:20Z"),
        ],
      }),
      { event: "schedule" },
    );
    expect(missLines(r.lines)).toEqual([
      `::error::NIGHTLY_CONDUCTOR clock-missed: the night from 2026-12-03T06:07:00Z had no clock run, and the conductor dispatched none of its 8 nightlies (${ALL.join(", ")}); this fallback started 2026-12-05T15:17:00Z, after that night ended`,
    ]);
    expect(r.code).toBe(1);
  });

  it("old logs with no night-check lines raise no report for a night two or three back that a fallback already ran its look-back over", async () => {
    const old = fallbackRun(
      "2026-12-04T10:30:00Z",
      "NIGHTLY_CONDUCTOR_SUMMARY dispatched=0 completed=0 wait_exceeded=0 skipped=8 dispatch_failed=0 total=8\n::error::NIGHTLY_CONDUCTOR clock-missed: the night from 2026-12-03T06:07:00Z had no clock run, and the conductor dispatched none of its 8 nightlies (x); this fallback started 2026-12-04T10:30:00Z, after that night ended",
    );
    const r = await run(
      fakeGitHub({
        start: at("2026-12-05T15:17:00Z"),
        prior: [
          ...passOn("2026-12-02"),
          old,
          ...passOn("2026-12-04"),
          clockRun("2026-12-05T06:07:08Z"),
          ...pass("2026-12-05T06:07:20Z"),
        ],
      }),
      { event: "schedule" },
    );
    expect(missLines(r.lines)).toEqual([]);
    expect(r.code).toBe(0);
  });

  it("#2327: a dead clock and a fallback starting 06:20Z report the miss and fail the run", async () => {
    const gh = fakeGitHub({
      start: at("2026-12-05T06:20:00Z"),
      prior: [...EARLY, clockRun("2026-12-04T06:07:09Z"), ...pass("2026-12-04T06:07:20Z")],
    });
    const r = await run(gh, { event: "schedule" });
    expect(r.results.filter((x) => x.outcome === "completed")).toHaveLength(ALL.length);
    expect(missLines(r.lines)).toEqual([
      "::error::NIGHTLY_CONDUCTOR clock-missed: the fallback cron dispatched 8 nightlies for the night from 2026-12-05T06:07:00Z, which had no clock run, so the Netlify clock had not run them",
    ]);
    expect(r.clockMissed).toBe(true);
    expect(r.code).toBe(1);
  });

  it("#2327: a clock run created at 06:40Z, while a 06:20Z fallback's pass is still going, is no miss", async () => {
    const gh = fakeGitHub({
      start: at("2026-12-05T06:20:00Z"),
      // fleet-smoke takes 30 min, so the pass ends after 06:40Z; the fake lists a run
      // only once its created_at has passed.
      pollsToComplete: { "fleet-smoke.yml": 60 },
      prior: [
        ...EARLY,
        clockRun("2026-12-04T06:07:09Z"),
        ...pass("2026-12-04T06:07:20Z"),
        clockRun("2026-12-05T06:40:00Z"),
      ],
    });
    const r = await run(gh, { event: "schedule" });
    expect(gh.now()).toBeGreaterThan(at("2026-12-05T06:40:00Z"));
    expect(dispatched(gh)).toEqual(ALL);
    expect(missLines(r.lines)).toEqual([]);
    expect(r.code).toBe(0);
  });

  it("#2328: a clock run at exactly 06:07:00.000Z the next night is not that night's clock run", async () => {
    // The pass runs past 06:07Z on the next day, so the next night's clock run is listed.
    const gh = fakeGitHub({
      start: at("2026-12-06T02:00:00Z"),
      pollsToComplete: Object.fromEntries(ALL.map((f) => [f, 100_000])),
      prior: [...EARLY, ...pass("2026-12-04T06:07:20Z"), clockRun("2026-12-06T06:07:00.000Z")],
    });
    const r = await run(gh, { event: "schedule" });
    expect(gh.now()).toBeGreaterThan(at("2026-12-06T06:07:00Z"));
    expect(missLines(r.lines)).toContain(
      "::error::NIGHTLY_CONDUCTOR clock-missed: the fallback cron dispatched 8 nightlies for the night from 2026-12-05T06:07:00Z, which had no clock run, so the Netlify clock had not run them",
    );
    expect(r.code).toBe(1);
  });

  it("a check of the night before that fails twice fails the run as clock-check-failed, not clock-missed", async () => {
    const gh = fakeGitHub({
      start: at("2026-12-05T15:17:00Z"),
      prior: [...EARLY, clockRun("2026-12-05T06:07:08Z"), ...pass("2026-12-05T06:07:20Z")],
    });
    const r = await run(failing(gh, "2026-12-04T06:07:00Z", 2), { event: "schedule" });
    expect(r.lines.filter((l) => /previous-night check error=.*502/.test(l))).toHaveLength(2);
    expect(checkFailed(r.lines)).toEqual([
      "::error::NIGHTLY_CONDUCTOR clock-check-failed: could not finish checking the night from 2026-12-04T06:07:00Z (its clock run, or the nightlies the conductor dispatched in it); the API failed twice, 30 s apart, so whether that night was missed is unknown",
    ]);
    expect(r.lines).toContain(
      "NIGHTLY_CONDUCTOR night-check night=2026-12-04T06:07:00Z result=unknown",
    );
    expect(missLines(r.lines).filter((l) => !l.includes("clock-check-failed"))).toEqual([]);
    expect(r.clockMissed).toBe(false);
    expect(r.code).toBe(1);
  });

  it("one failed check of the night before is retried, and a healthy night stays green", async () => {
    const gh = fakeGitHub({
      start: at("2026-12-05T15:17:00Z"),
      prior: [
        ...EARLY,
        clockRun("2026-12-04T06:07:09Z"),
        ...pass("2026-12-04T06:07:20Z"),
        clockRun("2026-12-05T06:07:08Z"),
        ...pass("2026-12-05T06:07:20Z"),
      ],
    });
    const r = await run(failing(gh, "2026-12-04T06:07:00Z", 1, "fleet-db-backup.yml"), {
      event: "schedule",
    });
    expect(r.lines.filter((l) => /previous-night check error=.*502/.test(l))).toHaveLength(1);
    expect(gh.sleeps).toEqual([POLL_SECONDS * 1000]);
    expect(checkFailed(r.lines)).toEqual([]);
    expect(r.code).toBe(0);
  });

  it("a check of the fallback's own night that fails twice fails the run as clock-check-failed", async () => {
    const gh = fakeGitHub({
      start: at("2026-12-05T06:20:00Z"),
      prior: [...EARLY, clockRun("2026-12-04T06:07:09Z"), ...pass("2026-12-04T06:07:20Z")],
    });
    const r = await run(failing(gh, "2026-12-05T06:07:00Z", 2), { event: "schedule" });
    expect(dispatched(gh)).toEqual(ALL);
    expect(r.lines.filter((l) => /NIGHTLY_CONDUCTOR clock check error=.*502/.test(l))).toHaveLength(
      2,
    );
    expect(checkFailed(r.lines)).toEqual([
      "::error::NIGHTLY_CONDUCTOR clock-check-failed: could not finish checking the night from 2026-12-05T06:07:00Z (its clock run, or the nightlies the conductor dispatched in it); the API failed twice, 30 s apart, so whether that night was missed is unknown",
    ]);
    expect(r.clockMissed).toBe(false);
    expect(r.code).toBe(1);
  });
});

describe("nightly-conductor — what a cut-off, unreadable or unnamed log settles (review round 2)", () => {
  const at = (t: string) => Date.parse(t);
  const clockRun = (created: string) =>
    conductedRun(CONDUCTOR, at(created), { triggering_actor: { login: "tucksravin" } });
  const missLines = (lines: string[]) => lines.filter((l) => l.includes("clock-missed"));
  // The two nights before the one each test reports on ran their pass.
  const EARLY = [...passOn("2026-12-02"), ...passOn("2026-12-03")];
  // Fails the listing of the conductor's runs created since `since`, `times` times.
  const failingList = (gh: ReturnType<typeof fakeGitHub>, since: string, times: number) => {
    let left = times;
    const fetch: FetchLike = async (url, init) =>
      url.includes(`/workflows/${CONDUCTOR}/runs`) &&
      url.includes(encodeURIComponent(`>=${since}`)) &&
      left-- > 0
        ? { ok: false, status: 502, text: async () => "bad gateway" }
        : gh.fetch(url, init);
    return { ...gh, fetch };
  };
  const checks = (night: string, result: string) =>
    `NIGHTLY_CONDUCTOR night-check night=${night} result=${result}`;

  it("a fallback's own night whose clock run is missing is reported as missed, and its check line says so", async () => {
    const r = await run(
      fakeGitHub({
        start: at("2026-12-05T06:20:00Z"),
        prior: [...EARLY, clockRun("2026-12-04T06:07:09Z"), ...passOn("2026-12-04")],
      }),
      { event: "schedule" },
    );
    expect(r.lines).toContain(checks("2026-12-05T06:07:00Z", "missed"));
    expect(missLines(r.lines)).toHaveLength(1);
  });

  it("a fallback's own night whose clock check failed twice is printed as unknown", async () => {
    const gh = fakeGitHub({
      start: at("2026-12-05T06:20:00Z"),
      prior: [...EARLY, clockRun("2026-12-04T06:07:09Z"), ...passOn("2026-12-04")],
    });
    const r = await run(failingList(gh, "2026-12-05T06:07:00Z", 2), { event: "schedule" });
    expect(r.lines).toContain(checks("2026-12-05T06:07:00Z", "unknown"));
    expect(r.code).toBe(1);
  });

  it("a night judged unknown with no clock run is missed even though its nightlies ran", async () => {
    const r = await run(
      fakeGitHub({
        start: at("2026-12-05T15:17:00Z"),
        prior: [
          ...EARLY,
          ...passOn("2026-12-04"),
          fallbackRun(
            "2026-12-04T12:00:00Z",
            `${checks("2026-12-04T06:07:00Z", "unknown")}\nNIGHTLY_CONDUCTOR checks-done`,
          ),
          clockRun("2026-12-05T06:07:08Z"),
          ...passOn("2026-12-05"),
        ],
      }),
      { event: "schedule" },
    );
    expect(missLines(r.lines)).toEqual([
      `::error::NIGHTLY_CONDUCTOR clock-missed: the night from 2026-12-04T06:07:00Z had no clock run, though its nightlies ran; this fallback started 2026-12-05T15:17:00Z, after that night ended`,
    ]);
    expect(r.code).toBe(1);
  });

  it("a second fallback in the same night does not repeat an own-night miss the first one settled", async () => {
    const history = [...EARLY, ...passOn("2026-12-04")];
    const first = await run(fakeGitHub({ start: at("2026-12-05T09:00:00Z"), prior: history }), {
      event: "schedule",
    });
    expect(first.lines).toContain(checks("2026-12-05T06:07:00Z", "missed"));
    const gh = fakeGitHub({
      start: at("2026-12-05T10:00:00Z"),
      prior: [
        ...history,
        fallbackRun("2026-12-05T09:00:00Z", first.lines.join("\n")),
        ...ALL.filter((f) => f !== "fleet-smoke.yml").map((f) =>
          conductedRun(f, at("2026-12-05T09:00:30Z")),
        ),
      ],
    });
    const r = await run(gh, { event: "schedule" });
    expect(dispatched(gh)).toEqual(["fleet-smoke.yml"]);
    expect(missLines(r.lines)).toEqual([]);
    expect(r.lines.filter((l) => l.includes("night=2026-12-05T06:07:00Z"))).toEqual([]);
  });

  it("the newest settled result for a night wins: an older clean line does not hide a newer unknown one", async () => {
    const r = await run(
      fakeGitHub({
        start: at("2026-12-05T15:17:00Z"),
        prior: [
          ...EARLY,
          clockRun("2026-12-05T06:07:08Z"),
          ...passOn("2026-12-05"),
          fallbackRun(
            "2026-12-04T09:00:00Z",
            `${checks("2026-12-04T06:07:00Z", "clean")}\nNIGHTLY_CONDUCTOR checks-done`,
          ),
          fallbackRun(
            "2026-12-04T20:00:00Z",
            `${checks("2026-12-04T06:07:00Z", "unknown")}\nNIGHTLY_CONDUCTOR checks-done`,
          ),
        ],
      }),
      { event: "schedule" },
    );
    expect(missLines(r.lines)).toEqual([
      `::error::NIGHTLY_CONDUCTOR clock-missed: the night from 2026-12-04T06:07:00Z had no clock run, and the conductor dispatched none of its 8 nightlies (${ALL.join(", ")}); this fallback started 2026-12-05T15:17:00Z, after that night ended`,
    ]);
  });

  it("a night three back that an earlier fallback marked unknown is judged by the look-back", async () => {
    const r = await run(
      fakeGitHub({
        start: at("2026-12-06T10:30:00Z"),
        prior: [
          ...passOn("2026-12-04"),
          ...passOn("2026-12-05"),
          clockRun("2026-12-06T06:07:08Z"),
          ...passOn("2026-12-06"),
          fallbackRun(
            "2026-12-04T12:00:00Z",
            `${checks("2026-12-03T06:07:00Z", "unknown")}\nNIGHTLY_CONDUCTOR checks-done`,
          ),
        ],
      }),
      { event: "schedule" },
    );
    expect(missLines(r.lines)).toEqual([
      `::error::NIGHTLY_CONDUCTOR clock-missed: the night from 2026-12-03T06:07:00Z had no clock run, and the conductor dispatched none of its 8 nightlies (${ALL.join(", ")}); this fallback started 2026-12-06T10:30:00Z, after that night ended`,
    ]);
    expect(r.code).toBe(1);
  });

  it("a fallback covers only the 24 h after the night it looks at: earlier or later runs do not stop a judgement", async () => {
    const r = await run(
      fakeGitHub({
        start: at("2026-12-05T15:17:00Z"),
        prior: [
          ...passOn("2026-12-04"),
          ...passOn("2026-12-02"),
          fallbackRun("2026-12-03T10:00:00Z", "NIGHTLY_CONDUCTOR checks-done"),
          fallbackRun("2026-12-05T09:00:00Z", "NIGHTLY_CONDUCTOR checks-done"),
          clockRun("2026-12-05T06:07:08Z"),
          ...passOn("2026-12-05"),
        ],
      }),
      { event: "schedule" },
    );
    expect(missLines(r.lines)).toEqual([
      `::error::NIGHTLY_CONDUCTOR clock-missed: the night from 2026-12-03T06:07:00Z had no clock run, and the conductor dispatched none of its 8 nightlies (${ALL.join(", ")}); this fallback started 2026-12-05T15:17:00Z, after that night ended`,
    ]);
  });

  it("a nightly dispatched exactly at the next night's 06:07:00.000Z is not counted for the night before it", async () => {
    const r = await run(
      fakeGitHub({
        start: at("2026-12-05T15:17:00Z"),
        prior: [
          ...passOn("2026-12-02"),
          ...passOn("2026-12-04"),
          clockRun("2026-12-05T06:07:08Z"),
          ...passOn("2026-12-05"),
          conductedRun("fleet-smoke.yml", at("2026-12-04T06:07:00.000Z")),
        ],
      }),
      { event: "schedule" },
    );
    expect(missLines(r.lines)).toEqual([
      `::error::NIGHTLY_CONDUCTOR clock-missed: the night from 2026-12-03T06:07:00Z had no clock run, and the conductor dispatched none of its 8 nightlies (${ALL.join(", ")}); this fallback started 2026-12-05T15:17:00Z, after that night ended`,
    ]);
  });

  it("a fallback whose conduct job is not named conduct settles nothing", async () => {
    const r = await run(
      fakeGitHub({
        start: at("2026-12-05T15:17:00Z"),
        prior: [
          ...EARLY,
          clockRun("2026-12-05T06:07:08Z"),
          ...passOn("2026-12-05"),
          fallbackRun(
            "2026-12-04T12:00:00Z",
            `${checks("2026-12-04T06:07:00Z", "clean")}\nNIGHTLY_CONDUCTOR checks-done`,
            { jobName: "lint" },
          ),
        ],
      }),
      { event: "schedule" },
    );
    expect(r.lines.filter((l) => /settled-log unreadable run=\d+ /.test(l))).toHaveLength(1);
    expect(missLines(r.lines)).toEqual([
      `::error::NIGHTLY_CONDUCTOR clock-missed: the night from 2026-12-04T06:07:00Z had no clock run, and the conductor dispatched none of its 8 nightlies (${ALL.join(", ")}); this fallback started 2026-12-05T15:17:00Z, after that night ended`,
    ]);
  });

  it("an unreadable log's error is one line, cut to 200 characters", async () => {
    const r = await run(
      fakeGitHub({
        start: at("2026-12-05T15:17:00Z"),
        prior: [
          ...EARLY,
          clockRun("2026-12-05T06:07:08Z"),
          ...passOn("2026-12-05"),
          fallbackRun("2026-12-04T12:00:00Z", "", { unreadable: true }),
        ],
      }),
      { event: "schedule" },
    );
    const line = r.lines.find((l) => l.includes("settled-log unreadable"))!;
    expect(line).toBeDefined();
    expect(line).not.toContain("\n");
    const why = line.slice(line.indexOf("error=") + "error=".length);
    expect(why.length).toBeLessThanOrEqual(200);
    expect(why).toContain("<Code>NoSuchKey</Code>");
  });

  it("a string run id names the run itself: its own unfinished log is not read", async () => {
    const gh = fakeGitHub({
      start: at("2026-12-05T09:00:00Z"),
      prior: [
        ...EARLY,
        ...passOn("2026-12-04"),
        clockRun("2026-12-05T06:07:08Z"),
        ...passOn("2026-12-05"),
        fallbackRun("2026-12-05T08:59:00Z", "", { unreadable: true }),
      ],
    });
    // The fake numbers the prior runs from 500, in order: this run is the last one listed.
    const own = String(500 + 33);
    const r = await run(gh, { event: "schedule", runId: own });
    expect(r.lines.filter((l) => l.includes("settled-log unreadable"))).toEqual([]);
    expect(gh.calls).not.toContain(`GET actions/runs/${own}/jobs`);
  });

  for (const [name, cut] of [
    [
      "cut after three lines",
      "NIGHTLY_CONDUCTOR_PLAN total=8\nNIGHTLY fleet-db-backup.yml dispatched run=1 at=2026-12-05T09:00:00Z\nNIGHTLY fleet-prismic-drift.yml dispatched run=2 at=2026-12-05T09:00:30Z",
    ],
    [
      "cut between the summary and the checks",
      "NIGHTLY_CONDUCTOR_PLAN total=8\nNIGHTLY fleet-db-backup.yml dispatched run=1 at=2026-12-05T09:00:00Z\nNIGHTLY_CONDUCTOR_SUMMARY dispatched=0 completed=0 wait_exceeded=0 skipped=8 dispatch_failed=0 total=8",
    ],
  ] as const) {
    it(`a fallback ${name} covers nothing: the night it did not check is reported once, by the next fallback`, async () => {
      const day = (d: string) => [clockRun(`${d}T06:07:08Z`), ...passOn(d)];
      const f2 = fakeGitHub({
        start: at("2026-12-06T09:00:00Z"),
        prior: [
          ...passOn("2026-12-03"),
          ...day("2026-12-05"),
          fallbackRun("2026-12-05T09:00:00Z", cut),
          ...day("2026-12-06"),
        ],
      });
      const one = await run(f2, { event: "schedule" });
      expect(missLines(one.lines)).toHaveLength(1);
      expect(missLines(one.lines)[0]).toContain(
        "the night from 2026-12-04T06:07:00Z had no clock run",
      );
      const f3 = fakeGitHub({
        start: at("2026-12-07T09:00:00Z"),
        prior: [
          ...passOn("2026-12-03"),
          ...day("2026-12-05"),
          fallbackRun("2026-12-05T09:00:00Z", cut),
          ...day("2026-12-06"),
          fallbackRun("2026-12-06T09:00:00Z", one.lines.join("\n")),
          ...day("2026-12-07"),
        ],
      });
      const two = await run(f3, { event: "schedule" });
      expect(missLines(two.lines)).toEqual([]);
      expect(two.code).toBe(0);
    });
  }
});

describe("nightly-conductor — round 3: the lines a run writes, and the options its environment gives", () => {
  const at = (t: string) => Date.parse(t);
  const clockRun = (created: string) =>
    conductedRun(CONDUCTOR, at(created), { triggering_actor: { login: "tucksravin" } });
  const missLines = (lines: string[]) => lines.filter((l) => l.includes("clock-missed"));
  const checks = (night: string, result: string) =>
    `NIGHTLY_CONDUCTOR night-check night=${night} result=${result}`;
  // The two nights before the one each test reports on ran their pass.
  const EARLY = [...passOn("2026-12-02"), ...passOn("2026-12-03")];
  const body = "<Error>\n  boom\n</Error>";
  // Fails the first `times` requests whose url matches, answering a 502 with `body`.
  const failingWith = (
    gh: ReturnType<typeof fakeGitHub>,
    match: (url: string) => boolean,
    times: number,
  ) => {
    let left = times;
    const fetch: FetchLike = async (url, init) =>
      match(url) && left-- > 0
        ? { ok: false, status: 502, text: async () => body }
        : gh.fetch(url, init);
    return { ...gh, fetch };
  };

  it("checks-done is the last line of a schedule run, and a dispatch run never prints it", async () => {
    const sched = await run(
      fakeGitHub({
        start: at("2026-12-05T15:17:00Z"),
        prior: [...EARLY, clockRun("2026-12-05T06:07:08Z"), ...passOn("2026-12-05")],
      }),
      { event: "schedule" },
    );
    expect(sched.lines.at(-1)).toBe("NIGHTLY_CONDUCTOR checks-done");
    expect(sched.lines.filter((l) => l.includes("checks-done"))).toHaveLength(1);
    expect(sched.lines).toContain(checks("2026-12-04T06:07:00Z", "missed"));
    const dispatch = await run(fakeGitHub());
    expect(dispatch.lines.some((l) => l.includes("checks-done"))).toBe(false);
  });

  it("an --only run prints the total it will run, not the whole plan", async () => {
    const r = await run(fakeGitHub(), { only: ["fleet-smoke.yml"] });
    expect(r.lines[0]).toBe("NIGHTLY_CONDUCTOR_PLAN total=1");
  });

  it("the run's own id comes from GITHUB_RUN_ID as a string, and the options carry it", () => {
    expect(
      envOptions({
        GITHUB_TOKEN: "t",
        GITHUB_REPOSITORY: "reddoorla/reddoor-maintenance",
        GITHUB_EVENT_NAME: "schedule",
        GITHUB_RUN_ID: "533",
      }),
    ).toEqual({
      token: "t",
      repo: "reddoorla/reddoor-maintenance",
      event: "schedule",
      runId: "533",
    });
  });

  it("the night before is always judged, even when a fallback earlier in this night checked it", async () => {
    const r = await run(
      fakeGitHub({
        start: at("2026-12-05T15:17:00Z"),
        prior: [
          ...EARLY,
          clockRun("2026-12-05T06:07:08Z"),
          ...passOn("2026-12-05"),
          fallbackRun("2026-12-05T10:00:00Z", "NIGHTLY_CONDUCTOR checks-done"),
        ],
      }),
      { event: "schedule" },
    );
    expect(missLines(r.lines)).toEqual([
      `::error::NIGHTLY_CONDUCTOR clock-missed: the night from 2026-12-04T06:07:00Z had no clock run, and the conductor dispatched none of its 8 nightlies (${ALL.join(", ")}); this fallback started 2026-12-05T15:17:00Z, after that night ended`,
    ]);
  });

  it("a fallback that started after this run does not settle the night before for it", async () => {
    const r = await run(
      fakeGitHub({
        start: at("2026-12-05T15:17:00Z"),
        pollsToComplete: { "fleet-smoke.yml": 2 },
        prior: [
          ...EARLY,
          clockRun("2026-12-05T06:07:08Z"),
          ...passOn("2026-12-05").filter((x) => x.file !== "fleet-smoke.yml"),
          fallbackRun(
            "2026-12-05T15:17:30Z",
            `${checks("2026-12-04T06:07:00Z", "clean")}\nNIGHTLY_CONDUCTOR checks-done`,
          ),
        ],
      }),
      { event: "schedule" },
    );
    expect(r.results.filter((x) => x.outcome !== "skipped").map((x) => x.file)).toEqual([
      "fleet-smoke.yml",
    ]);
    expect(missLines(r.lines)).toEqual([
      `::error::NIGHTLY_CONDUCTOR clock-missed: the night from 2026-12-04T06:07:00Z had no clock run, and the conductor dispatched none of its 8 nightlies (${ALL.join(", ")}); this fallback started 2026-12-05T15:17:00Z, after that night ended`,
    ]);
  });

  it("an unreadable listing of the schedule runs is one line, its body squashed", async () => {
    const gh = failingWith(
      fakeGitHub({
        start: at("2026-12-05T15:17:00Z"),
        prior: [...EARLY, clockRun("2026-12-05T06:07:08Z"), ...passOn("2026-12-05")],
      }),
      (u) => u.includes("event=schedule"),
      1,
    );
    const r = await run(gh, { event: "schedule" });
    const line = r.lines.find((l) => l.includes("settled-runs unreadable"))!;
    expect(line).toBeDefined();
    expect(line).not.toContain("\n");
    expect(line).toContain("<Error> boom </Error>");
  });

  it("a failed clock check is one line on each attempt, its body squashed", async () => {
    const gh = failingWith(
      fakeGitHub({
        start: at("2026-12-05T06:20:00Z"),
        prior: [...EARLY, clockRun("2026-12-04T06:07:09Z"), ...passOn("2026-12-04")],
      }),
      (u) =>
        u.includes(`/workflows/${CONDUCTOR}/runs`) &&
        u.includes(encodeURIComponent(">=2026-12-05T06:07:00Z")),
      2,
    );
    const r = await run(gh, { event: "schedule" });
    const lines = r.lines.filter((l) => l.includes("clock check error="));
    expect(lines).toHaveLength(2);
    for (const l of lines) {
      expect(l).not.toContain("\n");
      expect(l).toContain("<Error> boom </Error>");
    }
  });
});

describe("nightly-conductor — what the workflow reads back", () => {
  it("writes the skipped key the close step's if: reads", async () => {
    expect(outputLines({ skipped: true })).toBe("skipped=yes\n");
    expect(outputLines({ skipped: false })).toBe("skipped=no\n");
    const src = await readFile(workflowPath(CONDUCTOR), "utf-8");
    expect(src).toContain("steps.conduct.outputs.skipped != 'yes'");
  });

  it("gives every API call 30 s", () => {
    expect(FETCH_TIMEOUT_MS).toBe(30_000);
  });
});

describe("nightly-conductor — arguments", () => {
  it("reads names with or without .yml and refuses one it does not conduct", () => {
    expect(parseOnly("fleet-smoke, fleet-prismic-drift.yml")).toEqual([
      "fleet-smoke.yml",
      "fleet-prismic-drift.yml",
    ]);
    expect(parseOnly("")).toEqual([]);
    expect(() => parseOnly("release-health")).toThrow(/release-health\.yml/);
    expect(parseArgs(["--only", "fleet-smoke", "--ref", "x", "--force"])).toEqual({
      only: ["fleet-smoke.yml"],
      ref: "x",
      force: true,
    });
    expect(() => parseArgs(["--bogus"])).toThrow();
  });
});

type Step = {
  name?: string;
  id?: string;
  "timeout-minutes": number;
  if?: string;
  env?: Record<string, string>;
  run?: string;
};
type Workflow = {
  on: {
    schedule?: { cron: string }[];
    workflow_dispatch?: { inputs?: Record<string, { options?: string[] }> };
    workflow_run?: unknown;
  };
  permissions: Record<string, string>;
  concurrency: unknown;
  jobs: Record<string, { "timeout-minutes": number; steps: Step[] }>;
};
const load = async (f: string) => yaml.load(await readFile(workflowPath(f), "utf-8")) as Workflow;

describe("nightly-conductor — the workflows it drives", () => {
  it("every conducted fleet nightly can be dispatched and has no cron of its own to run it twice", async () => {
    for (const n of NIGHTLIES.filter((x) => x.file !== "daily-reports.yml")) {
      const on = (await load(n.file)).on;
      expect(on, n.file).toHaveProperty("workflow_dispatch");
      expect(on.schedule, n.file).toBeUndefined();
    }
  });

  it("no conducted nightly is also chained to another workflow's run, so none runs twice", async () => {
    for (const n of NIGHTLIES) {
      const on = (await load(n.file)).on;
      expect(on, n.file).not.toHaveProperty("workflow_run");
    }
  });

  it("every input the conductor sends is one the workflow declares", async () => {
    for (const n of NIGHTLIES.filter((x) => x.inputs)) {
      const declared = (await load(n.file)).on.workflow_dispatch?.inputs ?? {};
      for (const [k, v] of Object.entries(n.inputs!)) {
        expect(declared, `${n.file} ${k}`).toHaveProperty(k);
        expect(declared[k]!.options ?? [v]).toContain(v);
      }
    }
  });

  it("the conductor can dispatch, has one daily fallback cron, and outlasts every wait", async () => {
    const wf = await load(CONDUCTOR);
    expect(wf.permissions.actions).toBe("write");
    expect(wf.on.schedule).toHaveLength(1);
    expect(wf.on.schedule?.[0]?.cron).toMatch(/^\d+ \d+ \* \* \*$/);
    expect(wf.on).toHaveProperty("workflow_dispatch");
    expect(wf.concurrency).toEqual({ group: "fleet-nightly", "cancel-in-progress": false });
    const job = wf.jobs.conduct!;
    const step = job.steps.find((s) => s.id === "conduct")!;
    const waits = NIGHTLIES.reduce((a, n) => a + n.waitMinutes, 0);
    expect(waits + NIGHTLIES.length * 2).toBeLessThan(step["timeout-minutes"]);
    expect(step["timeout-minutes"]).toBeLessThan(job["timeout-minutes"]);
    const close = job.steps.find((s) => s.name?.startsWith("Close the nightly-conductor"))!;
    expect(close.if).toContain("steps.conduct.outputs.skipped != 'yes'");
  });
});

describe("daily-reports — drafts early, sends at a fixed hour (Operator decisions 98)", () => {
  const step = async (name: string) =>
    (await load("daily-reports.yml")).jobs.daily!.steps.find((s) => s.name === name)!;
  const head = (s: Step) => (s.run ?? "").split("\n").slice(0, 4).join("\n");

  it("offers all, draft and send, and a scheduled run (no inputs) only sends", async () => {
    const wf = await load("daily-reports.yml");
    expect(wf.on.workflow_dispatch?.inputs?.mode?.options).toEqual(["all", "draft", "send"]);
    for (const n of ["Draft due reports", "Send approved reports", "Email the operator digest"])
      expect((await step(n)).env?.MODE, n).toBe("${{ inputs.mode || 'send' }}");
  });

  it("a send run skips drafting and the digest; a draft run skips the send", async () => {
    expect(head(await step("Draft due reports"))).toMatch(
      /^if \[ "\$MODE" = "send" \] && \[ -z "\$PREVIEW_SITE" \]; then\n.*\n\s+exit 0\n/,
    );
    expect(head(await step("Send approved reports"))).toMatch(
      /^if \[ "\$MODE" = "draft" \]; then\n.*\n\s+exit 0\n/,
    );
    expect(head(await step("Email the operator digest"))).toMatch(
      /^if \[ "\$\{MODE:-\}" = "send" \]; then\n.*\n\s+exit 0\n/,
    );
  });

  it("keeps one daily fallback cron (its send gating is run in nightly-shell-steps.test.ts)", async () => {
    const cron = (await load("daily-reports.yml")).on.schedule ?? [];
    expect(cron).toHaveLength(1);
    expect(cron[0]?.cron).toMatch(/^\d+ \d+ \* \* \*$/);
  });
});
