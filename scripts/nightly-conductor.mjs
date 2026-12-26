#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { flagValue, isMain, sleep as realSleep } from "./lib/cli.mjs";

export const CONDUCTOR = "fleet-nightly.yml";
// Adding a nightly: the night before the change has no dispatch of it, so the next
// fallback's look-back reports that night as short by one, once.
export const NIGHTLIES = [
  { file: "fleet-db-backup.yml", waitMinutes: 15 },
  { file: "fleet-prismic-drift.yml", waitMinutes: 20 },
  { file: "fleet-prismic-sync.yml", waitMinutes: 20 },
  { file: "fleet-security.yml", waitMinutes: 30 },
  { file: "fleet-lighthouse.yml", waitMinutes: 50 },
  { file: "fleet-smoke.yml", waitMinutes: 50 },
  { file: "fleet-form-e2e.yml", waitMinutes: 40 },
  { file: "daily-reports.yml", waitMinutes: 30, inputs: { mode: "draft" } },
];
export const POLL_SECONDS = 30;
export const FETCH_TIMEOUT_MS = 30_000;
export const DISPATCHER = "github-actions[bot]";
export const CLOCK_UTC = "06:07";

// A night runs from one CLOCK_UTC to the next, so it holds the clock's own pass and
// any fallback that starts within it; a fallback can start so late that it lands in the
// next night, which the look-back below covers (#2326).
export function nightStart(ms) {
  const d = new Date(ms);
  const [h, m] = CLOCK_UTC.split(":").map(Number);
  const today = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), h, m);
  return today <= ms ? today : today - 24 * 3600_000;
}

const DAY = 24 * 3600_000;
const API = "https://api.github.com";
const LOOK_BACK_NIGHTS = 3;
const NIGHT_CHECK = /NIGHTLY_CONDUCTOR night-check night=(\S+) result=(clean|missed|unknown)/g;

const isoZ = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

export function parseOnly(raw) {
  const names = String(raw ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => (s.endsWith(".yml") ? s : `${s}.yml`));
  const known = new Set(NIGHTLIES.map((n) => n.file));
  const unknown = names.filter((n) => !known.has(n));
  if (unknown.length) throw new Error(`--only names no conducted nightly: ${unknown.join(", ")}`);
  return names;
}

export function parseArgs(argv) {
  const o = { only: [], ref: "main", force: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => flagValue(argv[++i], a);
    if (a === "--only") o.only = parseOnly(next());
    else if (a === "--ref") o.ref = next();
    else if (a === "--force") o.force = true;
    else throw new Error(`unknown argument ${a}`);
  }
  return o;
}

function client({ fetch, token, repo }) {
  const headers = {
    authorization: `Bearer ${token}`,
    accept: "application/vnd.github+json",
    "x-github-api-version": "2022-11-28",
  };
  return async (method, path, body) => {
    const res = await fetch(`${API}/repos/${repo}/${path}`, {
      method,
      headers: body ? { ...headers, "content-type": "application/json" } : headers,
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${text.slice(0, 300)}`);
    if (method === "GET" && /\/logs$/.test(path)) return text;
    return text ? JSON.parse(text) : {};
  };
}

async function dispatchedOnMainSince(api, file, since) {
  const body = await api(
    "GET",
    `actions/workflows/${file}/runs?event=workflow_dispatch&branch=main&created=${encodeURIComponent(`>=${isoZ(since)}`)}&per_page=50`,
  );
  if (!Array.isArray(body.workflow_runs))
    throw new Error(`${file} runs listing had no workflow_runs`);
  return body.workflow_runs.filter((r) => Date.parse(r.created_at) >= since);
}

export async function alreadyConducted(api, file, { since }) {
  const runs = await dispatchedOnMainSince(api, file, since);
  return runs.find((r) => r.triggering_actor?.login === DISPATCHER) ?? null;
}

// The clock dispatches the conductor itself on main; the fallback is a `schedule` run.
// Only that night's: a fallback still running at the next 06:07Z sees the next clock's
// run queued behind it, and must not take it for the night it is reporting on.
export async function clockRanSince(api, since) {
  const runs = await dispatchedOnMainSince(api, CONDUCTOR, since);
  return runs.some((r) => Date.parse(r.created_at) < since + DAY);
}

async function conductedIn(api, file, night) {
  const runs = await dispatchedOnMainSince(api, file, night);
  return runs.some(
    (r) => r.triggering_actor?.login === DISPATCHER && Date.parse(r.created_at) < night + DAY,
  );
}

// The conductor's own schedule runs since `since`: the fallbacks, whose conduct logs carry
// the night-check lines they settled (#2347, #2348, #2352).
async function schedulesSince(api, since) {
  const body = await api(
    "GET",
    `actions/workflows/${CONDUCTOR}/runs?event=schedule&branch=main&created=${encodeURIComponent(`>=${isoZ(since)}`)}&per_page=100`,
  );
  if (!Array.isArray(body.workflow_runs))
    throw new Error(`${CONDUCTOR} schedule runs listing had no workflow_runs`);
  return body.workflow_runs;
}

// An API error on one line, so a multi-line body cannot split the log's line.
const oneLine = (e) => String(e.message).replace(/\s+/g, " ").slice(0, 200);

// Reads each fallback's conduct log, oldest first, so the newest result for a night wins.
// A log that cannot be read settles nothing and is said so. A log covers the window it
// looked back over only when it got to its last line (checks-done), or when it is from
// before the plan line, when only the summary was printed, after the checks.
async function readSettled(api, runs, say) {
  const settled = new Map();
  const covered = [];
  for (const r of [...runs].sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at))) {
    let text;
    try {
      const jobs = await api("GET", `actions/runs/${r.id}/jobs`);
      const job = jobs.jobs?.find((j) => j.name === "conduct");
      if (!job) throw new Error("no conduct job");
      text = await api("GET", `actions/jobs/${job.id}/logs`);
    } catch (e) {
      say(`NIGHTLY_CONDUCTOR settled-log unreadable run=${r.id} error=${oneLine(e)}`);
      continue;
    }
    const done =
      text.includes("NIGHTLY_CONDUCTOR checks-done") ||
      (text.includes("NIGHTLY_CONDUCTOR_SUMMARY") && !text.includes("NIGHTLY_CONDUCTOR_PLAN"));
    if (done) covered.push(Date.parse(r.created_at));
    for (const m of text.matchAll(NIGHT_CHECK)) settled.set(Date.parse(m[1]), m[2]);
  }
  return { settled, covered };
}

// Whether a finished night is missed: any of its eight nightlies the conductor did not
// dispatch on main in it. A night that was unknown before is also missed when it had no
// clock run, even if its nightlies ran (#2352).
async function judgeNight(api, night, status) {
  const unrun = [];
  for (const n of NIGHTLIES) if (!(await conductedIn(api, n.file, night))) unrun.push(n.file);
  const clockRan =
    unrun.length > 0 || status === "unknown" ? await clockRanSince(api, night) : true;
  return { unrun, clockRan, missed: unrun.length > 0 || (status === "unknown" && !clockRan) };
}

function missedWording({ night, unrun, clockRan }, startedAt) {
  const when = `this fallback started ${isoZ(startedAt)}, after that night ended`;
  const n = NIGHTLIES.length;
  if (unrun.length === n && !clockRan)
    return `the night from ${isoZ(night)} had no clock run, and the conductor dispatched none of its ${n} nightlies (${unrun.join(", ")}); ${when}`;
  if (unrun.length === n)
    return `the night from ${isoZ(night)} had a conductor run on main, but the conductor dispatched none of its ${n} nightlies (${unrun.join(", ")}); ${when}`;
  if (unrun.length > 0)
    return `the night from ${isoZ(night)} got only ${n - unrun.length} of its ${n} nightlies; the conductor never dispatched ${unrun.join(", ")}${clockRan ? "" : ", and that night had no clock run"}; ${when}`;
  return `the night from ${isoZ(night)} had no clock run, though its nightlies ran; ${when}`;
}

export async function conduct({
  fetch,
  token,
  repo,
  only,
  ref,
  force,
  event,
  runId,
  now,
  sleep,
  log,
}) {
  const api = client({ fetch, token, repo });
  const clock = now ?? (() => Date.now());
  const say = log ?? ((l) => process.stdout.write(`${l}\n`));
  const wait = sleep ?? realSleep;
  const startedAt = clock();
  const night = nightStart(startedAt);
  const plan = only.length ? NIGHTLIES.filter((n) => only.includes(n.file)) : NIGHTLIES;
  const results = [];
  say(`NIGHTLY_CONDUCTOR_PLAN total=${plan.length}`);
  for (const n of plan) {
    if (!force && ref === "main") {
      let prior;
      try {
        prior = await alreadyConducted(api, n.file, { since: night });
      } catch (e) {
        say(`NIGHTLY ${n.file} guard error=${e.message}; dispatching anyway`);
      }
      if (prior) {
        say(
          `NIGHTLY ${n.file} skipped: run ${prior.id} (created ${prior.created_at}) was dispatched by the conductor this night (since ${isoZ(night)})`,
        );
        results.push({ file: n.file, outcome: "skipped", id: prior.id });
        continue;
      }
    }
    const started = clock();
    let id;
    try {
      const d = await api("POST", `actions/workflows/${n.file}/dispatches`, {
        ref,
        ...(n.inputs ? { inputs: n.inputs } : {}),
        return_run_details: true,
      });
      id = d.workflow_run_id;
      if (!id) throw new Error("dispatch returned no workflow_run_id");
    } catch (e) {
      say(`NIGHTLY ${n.file} dispatch=failed error=${e.message}`);
      results.push({ file: n.file, outcome: "dispatch-failed" });
      continue;
    }
    say(`NIGHTLY ${n.file} dispatched run=${id} at=${isoZ(started)}`);
    let run = null;
    for (;;) {
      try {
        run = await api("GET", `actions/runs/${id}`);
      } catch (e) {
        say(`NIGHTLY ${n.file} poll error=${e.message}`);
      }
      if (run?.status === "completed") break;
      if (clock() - started >= n.waitMinutes * 60_000) break;
      await wait(POLL_SECONDS * 1000);
    }
    const minutes = Math.round((clock() - started) / 6000) / 10;
    if (run?.status === "completed") {
      say(`NIGHTLY ${n.file} run=${id} conclusion=${run.conclusion} minutes=${minutes}`);
      results.push({ file: n.file, outcome: "completed", conclusion: run.conclusion, id });
    } else {
      say(
        `NIGHTLY ${n.file} run=${id} still ${run?.status ?? "unknown"} after ${n.waitMinutes} min; moving on, it files its own issue if it fails`,
      );
      results.push({ file: n.file, outcome: "wait-exceeded", id });
    }
  }
  const count = (o) => results.filter((r) => r.outcome === o).length;
  const dispatched = count("completed") + count("wait-exceeded");
  say(
    `NIGHTLY_CONDUCTOR_SUMMARY dispatched=${dispatched} completed=${count("completed")} wait_exceeded=${count("wait-exceeded")} skipped=${count("skipped")} dispatch_failed=${count("dispatch-failed")} total=${plan.length}`,
  );
  // A check that fails twice is reported as clock-check-failed, not as a miss: the run
  // still fails, but the tracker does not say the clock missed when only the API did.
  let clockMissed = false;
  let checkFailed = false;
  const check = async (what, nightFrom, fn) => {
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        return await fn();
      } catch (e) {
        say(`NIGHTLY_CONDUCTOR ${what} check error=${oneLine(e)} (attempt ${attempt} of 2)`);
        if (attempt === 1) await wait(POLL_SECONDS * 1000);
      }
    }
    checkFailed = true;
    say(
      `::error::NIGHTLY_CONDUCTOR clock-check-failed: could not finish checking the night from ${isoZ(nightFrom)} (its clock run, or the nightlies the conductor dispatched in it); the API failed twice, 30 s apart, so whether that night was missed is unknown`,
    );
    return null;
  };
  const nightLine = (X, result) =>
    say(`NIGHTLY_CONDUCTOR night-check night=${isoZ(X)} result=${result}`);
  let settled = new Map();
  let covered = [];
  if (event === "schedule") {
    try {
      const runs = await schedulesSince(api, night - LOOK_BACK_NIGHTS * DAY);
      ({ settled, covered } = await readSettled(
        api,
        runs.filter((r) => String(r.id) !== String(runId) && Date.parse(r.created_at) < startedAt),
        say,
      ));
    } catch (e) {
      say(`NIGHTLY_CONDUCTOR settled-runs unreadable error=${oneLine(e)}`);
    }
  }
  // No grace for the clock: clockRanSince runs after the whole pass, so it already sees
  // a clock run created minutes late (#2327). A night an earlier fallback settled missed
  // is not reported twice (#2347).
  if (event === "schedule" && dispatched > 0 && settled.get(night) !== "missed") {
    const ran = await check("clock", night, () => clockRanSince(api, night));
    if (ran === null) nightLine(night, "unknown");
    else if (!ran) {
      clockMissed = true;
      nightLine(night, "missed");
      say(
        `::error::NIGHTLY_CONDUCTOR clock-missed: the fallback cron dispatched ${dispatched} nightlies for the night from ${isoZ(night)}, which had no clock run, so the Netlify clock had not run them`,
      );
    }
  }
  if (event === "schedule") {
    // The night before is always judged unless settled. Two or three back, a night with no
    // line is judged only when no covering fallback started in the 24 h after it ended:
    // such a fallback already looked back over it (see readSettled), so an old log raises
    // nothing and a cut-off one does not count as having looked.
    for (let k = 1; k <= LOOK_BACK_NIGHTS; k++) {
      const X = night - k * DAY;
      const s = settled.get(X);
      if (s === "clean" || s === "missed") continue;
      if (k > 1 && s !== "unknown" && covered.some((t) => t >= X + DAY && t < X + 2 * DAY))
        continue;
      const v = await check("previous-night", X, () => judgeNight(api, X, s));
      if (v === null) {
        nightLine(X, "unknown");
        continue;
      }
      nightLine(X, v.missed ? "missed" : "clean");
      if (v.missed) {
        clockMissed = true;
        say(
          `::error::NIGHTLY_CONDUCTOR clock-missed: ${missedWording(
            { night: X, ...v },
            startedAt,
          )}`,
        );
      }
    }
    say("NIGHTLY_CONDUCTOR checks-done");
  }
  return {
    skipped: count("skipped") === plan.length,
    clockMissed,
    results,
    code: count("dispatch-failed") > 0 || clockMissed || checkFailed ? 1 : 0,
  };
}

export function outputLines(r) {
  return `skipped=${r.skipped ? "yes" : "no"}\n`;
}

// The workflow's environment, as conduct reads it: this run's own id is GITHUB_RUN_ID.
export function envOptions(env) {
  const token = env.GITHUB_TOKEN;
  const repo = env.GITHUB_REPOSITORY;
  if (!token || !repo) throw new Error("GITHUB_TOKEN and GITHUB_REPOSITORY must be set");
  return { token, repo, event: env.GITHUB_EVENT_NAME ?? "", runId: env.GITHUB_RUN_ID };
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  const r = await conduct({ fetch: globalThis.fetch, ...envOptions(process.env), ...o });
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, outputLines(r));
  process.exitCode = r.code;
}

if (isMain(import.meta.url)) {
  main().catch((e) => {
    process.stderr.write(`nightly-conductor: ${e?.stack ?? e}\n`);
    process.exitCode = 1;
  });
}
