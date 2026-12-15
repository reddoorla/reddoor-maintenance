#!/usr/bin/env node
// P1-147 (workspace briefs/2026-12-15-p1-147-visibility-decision): size the last N days'
// GitHub Actions minutes per repo across the reddoorla installation, split by trigger,
// as the visibility decision's evidence. READ-ONLY: it lists runs and jobs, nothing else.
//
// Minutes are computed the way GitHub bills a private repo: each job's duration rounded UP
// to the whole minute, times the runner multiplier (Linux 1, Windows 2, macOS 10);
// self-hosted and skipped jobs are free. Public repos are not billed today, so this is
// "what these runs would cost if the repo were private".
//
// Output names PUBLIC repos only. Private repos are summed into one line, because this
// prints into a public repo's Actions log and private repo names are not to be published.
//
// Env: APP_ID, APP_PRIVATE_KEY (the reddoor-renovate App), OWNER (default reddoorla),
// DAYS (default 30). Mints its own installation tokens so a run past 60 minutes survives.
import crypto from "node:crypto";
import fs from "node:fs";

const OWNER = process.env.OWNER || "reddoorla";
const DAYS = Number(process.env.DAYS || 30);
const API = "https://api.github.com";
const until = new Date();
const since = new Date(until.getTime() - DAYS * 86400e3);

function jwt() {
  const now = Math.floor(Date.now() / 1000);
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const body = `${b64({ alg: "RS256", typ: "JWT" })}.${b64({ iat: now - 60, exp: now + 540, iss: process.env.APP_ID })}`;
  const sig = crypto.createSign("RSA-SHA256").update(body).sign(process.env.APP_PRIVATE_KEY, "base64url");
  return `${body}.${sig}`;
}

let token = null;
let tokenAt = 0;
let installationId = null;
async function getToken() {
  if (token && Date.now() - tokenAt < 45 * 60e3) return token;
  const h = { Authorization: `Bearer ${jwt()}`, Accept: "application/vnd.github+json" };
  if (!installationId) {
    const r = await fetch(`${API}/orgs/${OWNER}/installation`, { headers: h });
    if (!r.ok) throw new Error(`installation lookup ${r.status}`);
    installationId = (await r.json()).id;
  }
  const r = await fetch(`${API}/app/installations/${installationId}/access_tokens`, { method: "POST", headers: h });
  if (!r.ok) throw new Error(`token mint ${r.status}`);
  token = (await r.json()).token;
  tokenAt = Date.now();
  return token;
}

let calls = 0;
async function gh(path) {
  for (let attempt = 0; attempt < 6; attempt++) {
    const r = await fetch(path.startsWith("http") ? path : `${API}${path}`, {
      headers: { Authorization: `Bearer ${await getToken()}`, Accept: "application/vnd.github+json" },
    });
    calls++;
    const remaining = Number(r.headers.get("x-ratelimit-remaining") ?? 1000);
    const reset = Number(r.headers.get("x-ratelimit-reset") ?? 0) * 1000;
    if (r.status === 403 || r.status === 429) {
      if (remaining === 0 || r.status === 429) {
        const wait = Math.max(reset - Date.now(), 30e3) + 5e3;
        console.log(`rate limited; sleeping ${Math.round(wait / 1000)}s`);
        await new Promise((s) => setTimeout(s, wait));
        continue;
      }
    }
    if (r.status >= 500) {
      await new Promise((s) => setTimeout(s, 5e3 * (attempt + 1)));
      continue;
    }
    if (!r.ok) throw new Error(`${r.status} ${path}`);
    if (remaining < 50 && reset > Date.now()) {
      console.log(`rate budget low (${remaining}); sleeping until reset`);
      await new Promise((s) => setTimeout(s, reset - Date.now() + 5e3));
    }
    return r.json();
  }
  throw new Error(`gave up on ${path}`);
}

function bucket(event) {
  if (event === "schedule") return "schedule";
  if (["pull_request", "pull_request_target", "merge_group", "pull_request_review"].includes(event)) return "pr";
  if (event === "push") return "push";
  return "other";
}

function multiplier(labels) {
  const l = (labels || []).join(" ").toLowerCase();
  if (l.includes("self-hosted")) return 0;
  if (l.includes("macos")) return 10;
  if (l.includes("windows")) return 2;
  return 1;
}

async function listRuns(repo, from, to) {
  const q = `created=${from.toISOString()}..${to.toISOString()}`;
  const first = await gh(`/repos/${OWNER}/${repo}/actions/runs?per_page=100&${q}`);
  if (first.total_count > 1000 && to - from > 3600e3) {
    // The endpoint returns at most 1,000 results per filtered query: split the window.
    const mid = new Date((from.getTime() + to.getTime()) / 2);
    return [...(await listRuns(repo, from, mid)), ...(await listRuns(repo, new Date(mid.getTime() + 1), to))];
  }
  const runs = [...first.workflow_runs];
  for (let page = 2; runs.length < first.total_count && page <= 10; page++) {
    const next = await gh(`/repos/${OWNER}/${repo}/actions/runs?per_page=100&page=${page}&${q}`);
    if (!next.workflow_runs.length) break;
    runs.push(...next.workflow_runs);
  }
  return runs;
}

async function repoMinutes(repo) {
  const runs = await listRuns(repo, since, until);
  const out = { runs: runs.length, jobs: 0, min: { schedule: 0, pr: 0, push: 0, other: 0 }, byEvent: {}, byWorkflow: {} };
  for (const run of runs) {
    let jobs = [];
    for (let page = 1; ; page++) {
      const j = await gh(`/repos/${OWNER}/${repo}/actions/runs/${run.id}/jobs?filter=all&per_page=100&page=${page}`);
      jobs.push(...j.jobs);
      if (jobs.length >= j.total_count || !j.jobs.length) break;
    }
    let m = 0;
    for (const job of jobs) {
      if (!job.started_at || !job.completed_at || job.conclusion === "skipped") continue;
      const ms = new Date(job.completed_at) - new Date(job.started_at);
      if (ms <= 0) continue;
      m += Math.ceil(ms / 60e3) * multiplier(job.labels);
      out.jobs++;
    }
    const b = bucket(run.event);
    out.min[b] += m;
    out.byEvent[run.event] = (out.byEvent[run.event] || 0) + m;
    const wk = `${run.name} [${b}]`;
    out.byWorkflow[wk] = (out.byWorkflow[wk] || 0) + m;
  }
  return out;
}

const repos = [];
for (let page = 1; ; page++) {
  const r = await gh(`/installation/repositories?per_page=100&page=${page}`);
  repos.push(...r.repositories.filter((x) => x.owner.login === OWNER));
  if (r.repositories.length < 100) break;
}
console.log(`window ${since.toISOString()} .. ${until.toISOString()} (${DAYS} days); ${repos.length} repos in the installation`);

const result = { owner: OWNER, since: since.toISOString(), until: until.toISOString(), days: DAYS, public: {}, private: { repos: 0, runs: 0, min: { schedule: 0, pr: 0, push: 0, other: 0 } } };
for (const repo of repos.sort((a, b) => a.name.localeCompare(b.name))) {
  const r = await repoMinutes(repo.name);
  if (repo.private) {
    result.private.repos++;
    result.private.runs += r.runs;
    for (const k of Object.keys(r.min)) result.private.min[k] += r.min[k];
    console.log(`(private repo measured; name withheld) runs=${r.runs}`);
  } else {
    result.public[repo.name] = { archived: repo.archived, ...r };
    const t = Object.values(r.min).reduce((a, b) => a + b, 0);
    console.log(`${repo.name}${repo.archived ? " (archived)" : ""}: runs=${r.runs} jobs=${r.jobs} total=${t} schedule=${r.min.schedule} pr=${r.min.pr} push=${r.min.push} other=${r.min.other}`);
  }
}
result.apiCalls = calls;
fs.writeFileSync(process.env.OUT || "actions-minutes.json", JSON.stringify(result, null, 2));
console.log("ACTIONS_MINUTES_JSON_BEGIN");
console.log(JSON.stringify(result));
console.log("ACTIONS_MINUTES_JSON_END");
