// scripts/staging-sync.mjs: `prepare` against a real git repo and the real pnpm, `land` and
// `report` against a small stateful GitHub that keeps PRs, issues and staging's tip, so a test
// asserts what is left there (what merged, how many PRs and issues are open).
import { describe, it, expect, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import yaml from "js-yaml";
import type { RunResult } from "../../scripts/land-prs.mjs";
import {
  APP,
  ISSUE_TITLE,
  MAX_TRIES,
  land,
  parseArgs,
  prepare,
  readState,
  report,
  type State,
} from "../../scripts/staging-sync.mjs";
import { workflowPath } from "../build/_helpers/workflow-source.js";

const REPO = "reddoorla/a-site";
const MAIN = "a".repeat(40);
const STAGING = "b".repeat(40);
const HEAD = "c".repeat(40);
const MOVED = "d".repeat(40);
const RUN = "https://github.com/reddoorla/a-site/actions/runs/7";
const SCRIPT = join(import.meta.dirname, "../../scripts/staging-sync.mjs");

const roots: string[] = [];
afterAll(() => roots.forEach((r) => rmSync(r, { recursive: true, force: true })));

// ── a stateful GitHub ────────────────────────────────────────────────────────────────

interface FakePr {
  number: number;
  ref: string;
  user: string;
  sha: string;
  /** who authored the head commit */
  author: string;
  state: "open" | "closed";
  merged: boolean;
}
interface FakeIssue {
  number: number;
  title: string;
  body: string;
  user: string;
  state: "open" | "closed";
  assignees: string[];
  comments: string[];
}

class GitHub {
  prs: FakePr[] = [];
  issues: FakeIssue[] = [];
  tip = STAGING;
  /** `ci / ci` on the head, one answer per read; the last repeats. */
  ci: string[] = ["success"];
  /** Runs when the checks are read, for what happens while CI runs. */
  onChecks = () => {};
  merges: Record<string, string>[] = [];
  dispatches: Record<string, string>[] = [];
  pushes: string[] = [];
  deleted: string[] = [];
  /** the most bring-main PRs of this job's ever open at once */
  mostOpen = 0;
  calls: string[] = [];
  #next = 100;

  pr(over: Partial<FakePr>) {
    const pr: FakePr = {
      number: this.#next++,
      ref: "staging-sync/1-1",
      user: APP,
      sha: "e".repeat(40),
      author: APP,
      state: "open",
      merged: false,
      ...over,
    };
    this.prs.push(pr);
    return pr;
  }
  open = () => this.prs.filter((p) => p.state === "open");

  run = async (cmd: string, args: string[]): Promise<RunResult> => {
    this.calls.push([cmd, ...args].join(" "));
    if (cmd === "git") {
      expect(args).toContain("push");
      this.pushes.push(args.at(-1)!);
      return { code: 0, stdout: "", stderr: "" };
    }
    const [, path, ...rest] = args;
    const fields: Record<string, string> = {};
    let method = "";
    for (let i = 0; i < rest.length; i += 2) {
      if (rest[i] === "--method") method = rest[i + 1]!;
      else if (rest[i] === "-f") {
        const [k, ...v] = rest[i + 1]!.split("=");
        fields[k!] = v.join("=");
      } else throw new Error(`unexpected flag ${rest[i]}`);
    }
    method ||= Object.keys(fields).length ? "POST" : "GET";
    const out = this.#answer(method, path!.replace(`repos/${REPO}`, "").replace(/^\//, ""), fields);
    this.mostOpen = Math.max(
      this.mostOpen,
      this.open().filter((p) => p.ref.startsWith("staging-sync/")).length,
    );
    return { code: 0, stdout: out === null ? "" : JSON.stringify(out), stderr: "" };
  };

  #view = (p: FakePr) => ({
    number: p.number,
    title: "chore: bring main into staging",
    body: "",
    state: p.state,
    merged: p.merged,
    draft: false,
    mergeable_state: "clean",
    merge_commit_sha: "f".repeat(40),
    user: { login: p.user },
    head: { ref: p.ref, sha: p.sha, repo: { full_name: REPO } },
    base: { ref: "staging", repo: { full_name: REPO } },
  });

  #answer(method: string, path: string, f: Record<string, string>): unknown {
    const at = `${method} ${path}`;
    let m: RegExpExecArray | null;
    if (at === "GET ") return { allow_squash_merge: true, allow_merge_commit: true };
    if (/^GET rules\/branches\/staging\?/.test(at))
      return [
        {
          type: "required_status_checks",
          parameters: { required_status_checks: [{ context: "ci / ci" }] },
        },
      ];
    if (at === "GET branches/staging") return { commit: { sha: this.tip } };
    if (/^GET pulls\?base=staging&/.test(at)) return this.open().map(this.#view);
    if (/^GET pulls\/\d+\/files/.test(at)) return [];
    if ((m = /^GET pulls\/(\d+)$/.exec(at)))
      return this.#view(this.prs.find((p) => p.number === Number(m![1]))!);
    if (at === "POST pulls") {
      expect(f.base).toBe("staging");
      return this.#view(this.pr({ ref: f.head!, sha: HEAD }));
    }
    if ((m = /^PATCH pulls\/(\d+)$/.exec(at))) {
      const pr = this.prs.find((p) => p.number === Number(m![1]))!;
      pr.state = f.state as "closed";
      return this.#view(pr);
    }
    if ((m = /^PUT pulls\/(\d+)\/merge$/.exec(at))) {
      const pr = this.prs.find((p) => p.number === Number(m![1]))!;
      this.merges.push(f);
      Object.assign(pr, { state: "closed", merged: true });
      return { merged: true };
    }
    if ((m = /^DELETE git\/refs\/heads\/(.+)$/.exec(at))) {
      this.deleted.push(m[1]!);
      return null;
    }
    if (/^GET compare\/main\.\.\./.test(at))
      return { status: "ahead", merge_base_commit: { sha: MAIN } };
    if (/^GET compare\/staging\.\.\./.test(at)) return { status: "ahead" };
    if (/^GET commits\/\w+\/check-runs/.test(at)) {
      this.onChecks();
      const c = this.ci.length > 1 ? this.ci.shift()! : this.ci[0]!;
      const run = c === "pending" ? ["in_progress", null] : ["completed", c];
      return {
        total_count: 2,
        check_runs: [
          { name: "ci / ci", status: run[0], conclusion: run[1] },
          { name: "prismic-codegen", status: "completed", conclusion: "success" },
        ],
      };
    }
    if (/^GET commits\/\w+\/status/.test(at)) return { total_count: 0, statuses: [] };
    if ((m = /^GET commits\/(\w+)$/.exec(at)))
      return {
        author: { login: this.prs.find((p) => p.sha === m![1])?.author ?? APP },
        commit: { committer: { date: "2026-12-26T00:00:00Z" } },
      };
    if (/^GET issues\?/.test(at))
      return this.issues
        .filter((i) => i.state === "open")
        .map((i) => ({ ...i, user: { login: i.user } }));
    if (at === "POST issues") {
      const i: FakeIssue = {
        number: this.#next++,
        title: f.title!,
        body: f.body!,
        user: "github-actions[bot]",
        state: "open",
        assignees: [f["assignees[]"]!],
        comments: [],
      };
      this.issues.push(i);
      return i;
    }
    if ((m = /^POST issues\/(\d+)\/comments$/.exec(at))) {
      this.issues.find((i) => i.number === Number(m![1]))?.comments.push(f.body!);
      return {};
    }
    if ((m = /^PATCH issues\/(\d+)$/.exec(at))) {
      Object.assign(
        this.issues.find((i) => i.number === Number(m![1]))!,
        f,
      );
      return {};
    }
    if (/^POST actions\/workflows\/.+\/dispatches$/.test(at)) {
      this.dispatches.push({ path, ...f });
      return null;
    }
    throw new Error(`unexpected call: ${at}`);
  }
}

const MADE: State = {
  outcome: "made",
  branch: "staging-sync/7-1",
  sha: HEAD,
  main: MAIN,
  staging: STAGING,
};

function landOn(gh: GitHub) {
  let clock = Date.parse("2026-12-26T00:00:00Z");
  return land({
    state: MADE,
    repo: REPO,
    dir: "/site",
    runUrl: RUN,
    run: gh.run,
    log: () => {},
    sleep: async (ms) => void (clock += ms),
    now: () => clock,
  });
}
const reportOn = (gh: GitHub, state: State, tries = 1) =>
  report({
    state,
    repo: REPO,
    runUrl: RUN,
    workflow: "staging-sync.yml",
    tries,
    run: gh.run,
    log: () => {},
  });

// ── prepare ──────────────────────────────────────────────────────────────────────────

const ID = {
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
};
Object.assign(process.env, ID);
function git(cwd: string, ...args: string[]) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

/** A site whose `main` and `staging` each wrote `edits` since they parted. */
function site(onMain: Record<string, string>, onStaging: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "staging-sync-"));
  roots.push(root);
  const dir = join(root, "site");
  mkdirSync(dir);
  const commit = (files: Record<string, string>, message: string) => {
    for (const [f, text] of Object.entries(files)) writeFileSync(join(dir, f), text);
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "--allow-empty", "-m", message);
  };
  git(dir, "init", "-q", "-b", "main");
  commit({ "page.txt": "one\n" }, "base");
  git(dir, "branch", "staging");
  if (Object.keys(onMain).length) commit(onMain, "main");
  git(dir, "checkout", "-q", "staging");
  if (Object.keys(onStaging).length) commit(onStaging, "staging");
  git(dir, "checkout", "-q", "main");
  // what actions/checkout leaves with fetch-depth 0
  for (const b of ["main", "staging"]) git(dir, "update-ref", `refs/remotes/origin/${b}`, b);
  return dir;
}
const prep = (dir: string) => prepare({ dir, branch: "staging-sync/7-1" });

describe("staging-sync prepare", () => {
  it("does nothing when main is already in staging, so its own merge cannot start another", () => {
    const dir = site({}, { "new.txt": "staging\n" });
    expect(prep(dir)).toEqual({ outcome: "synced" });
    expect(git(dir, "branch", "--list", "staging-sync/*")).toBe("");
  });

  it("makes a merge commit of staging and main", () => {
    const dir = site({ "a.txt": "main\n" }, { "b.txt": "staging\n" });
    const s = prep(dir);
    expect(s).toMatchObject({ outcome: "made", branch: "staging-sync/7-1" });
    expect(git(dir, "rev-list", "--parents", "-1", s.sha!)).toBe(
      [s.sha, s.staging, s.main].join(" "),
    );
  });

  it("a real conflict makes nothing, names the file, and exits 2 through the CLI", () => {
    const dir = site({ "page.txt": "main's\n" }, { "page.txt": "staging's\n" });
    const state = join(dir, "..", "state.json");
    const output = join(dir, "..", "output");
    const r = spawnSync(
      process.execPath,
      [SCRIPT, "prepare", "--dir", dir, "--state", state, "--branch", "staging-sync/7-1"],
      { encoding: "utf8", env: { ...process.env, GITHUB_OUTPUT: output } },
    );
    expect(r.status).toBe(2);
    expect(readState(state)).toEqual({
      outcome: "conflict",
      detail: "main and staging conflict in: page.txt",
    });
    // what the workflow's later steps read: not `made`, so no token is minted and nothing lands
    expect(readFileSync(output, "utf8")).toBe("outcome=conflict\n");
    expect(git(dir, "branch", "--list", "staging-sync/*")).toBe("");
  });

  it("a crash leaves an error for report to flag", () => {
    const dir = site({ "a.txt": "main\n" }, {});
    git(dir, "update-ref", "-d", "refs/remotes/origin/staging");
    const state = join(dir, "..", "state.json");
    const r = spawnSync(
      process.execPath,
      [SCRIPT, "prepare", "--dir", dir, "--state", state, "--branch", "x"],
      { encoding: "utf8" },
    );
    expect(r.status).toBe(1);
    expect(readState(state)).toMatchObject({
      outcome: "error",
      detail: expect.stringContaining("origin/staging"),
    });
    expect(readState(join(dir, "none.json"))).toEqual({ outcome: "error" });
  });
});

// ── land ─────────────────────────────────────────────────────────────────────────────

describe("staging-sync land", () => {
  it("pushes, opens one PR, waits for ci / ci, and merges a merge commit pinned to the head", async () => {
    const gh = new GitHub();
    gh.ci = ["pending", "pending", "success"];
    let mergedEarly = false;
    gh.onChecks = () => void (mergedEarly ||= gh.merges.length > 0);
    expect(await landOn(gh)).toMatchObject({ outcome: "landed" });
    expect(gh.pushes).toEqual([`${HEAD}:refs/heads/staging-sync/7-1`]);
    expect(mergedEarly).toBe(false);
    expect(gh.ci).toEqual(["success"]);
    expect(gh.merges).toEqual([{ merge_method: "merge", sha: HEAD }]);
    expect(gh.mostOpen).toBe(1);
  });

  it("does not merge while ci / ci fails, and leaves the PR to look at", async () => {
    const gh = new GitHub();
    gh.ci = ["pending", "failure"];
    const s = await landOn(gh);
    expect(s).toMatchObject({ outcome: "blocked", detail: expect.stringContaining("ci / ci") });
    expect(gh.merges).toEqual([]);
    expect(gh.open()).toHaveLength(1);
  });

  it("does not merge when staging moved while CI ran: closes the PR and asks to run again", async () => {
    const gh = new GitHub();
    gh.onChecks = () => void (gh.tip = MOVED);
    expect(await landOn(gh)).toMatchObject({ outcome: "moved" });
    expect(gh.merges).toEqual([]);
    expect(gh.open()).toEqual([]);
    expect(gh.deleted).toEqual(["staging-sync/7-1"]);
  });

  it("closes this job's earlier PR before opening another", async () => {
    const gh = new GitHub();
    const old = gh.pr({});
    expect(await landOn(gh)).toMatchObject({ outcome: "landed" });
    expect(old).toMatchObject({ state: "closed", merged: false });
    expect(gh.mostOpen).toBe(1);
  });

  it.each([
    ["a session's", { ref: "claude/main-into-staging-20261226-1528", user: "tucksravin" }],
    ["one made by hand", { ref: "claude/bring-main-2026-12-24b", user: "tucksravin" }],
    ["this job's, with somebody's fix pushed to it", { author: "tucksravin" }],
  ])("opens no second PR while %s bring-main PR is open", async (_, over) => {
    const gh = new GitHub();
    const theirs = gh.pr(over);
    expect(await landOn(gh)).toMatchObject({
      outcome: "blocked",
      detail: expect.stringContaining(`#${theirs.number}`),
    });
    expect(gh.open()).toEqual([theirs]);
    expect(gh.pushes).toEqual([]);
  });

  it("an unrelated PR into staging does not hold it", async () => {
    const gh = new GitHub();
    const feature = gh.pr({ ref: "claude/menu-keyboard", user: "tucksravin" });
    expect(await landOn(gh)).toMatchObject({ outcome: "landed" });
    expect(gh.open()).toEqual([feature]);
  });
});

// ── report ───────────────────────────────────────────────────────────────────────────

const CONFLICT: State = {
  outcome: "conflict",
  detail: "main and staging conflict in: package.json",
};

describe("staging-sync report", () => {
  it("a conflict opens one issue, assigned to the operator, and later pushes only refresh it", async () => {
    const gh = new GitHub();
    for (let i = 0; i < 3; i++) expect(await reportOn(gh, CONFLICT)).toEqual({ flagged: true });
    expect(gh.issues).toHaveLength(1);
    expect(gh.issues[0]).toMatchObject({
      title: ISSUE_TITLE,
      state: "open",
      assignees: ["tucksravin"],
      comments: [],
    });
    expect(gh.issues[0]!.body).toContain("package.json");
    expect(gh.issues[0]!.body).toContain(RUN);
  });

  it("a new reason is a comment on the same issue", async () => {
    const gh = new GitHub();
    await reportOn(gh, CONFLICT);
    await reportOn(gh, { outcome: "blocked", detail: "#9 did not merge" });
    expect(gh.issues).toHaveLength(1);
    expect(gh.issues[0]!.comments).toHaveLength(1);
    expect(gh.issues[0]!.body).toContain("#9 did not merge");
  });

  it.each(["synced", "landed"] as const)(
    "%s closes the flag, and only the job's own",
    async (outcome) => {
      const gh = new GitHub();
      await reportOn(gh, CONFLICT);
      gh.issues.push({ ...gh.issues[0]!, number: 1, user: "someone" });
      expect(await reportOn(gh, { outcome })).toEqual({ flagged: false });
      expect(gh.issues.map((i) => i.state)).toEqual(["closed", "open"]);
    },
  );

  it("staging moved: dispatches the next try and flags nothing, until the last try", async () => {
    const gh = new GitHub();
    expect(await reportOn(gh, { outcome: "moved" }, MAX_TRIES - 1)).toEqual({ flagged: false });
    expect(gh.dispatches).toEqual([
      {
        path: "actions/workflows/staging-sync.yml/dispatches",
        ref: "main",
        "inputs[tries]": String(MAX_TRIES),
      },
    ]);
    expect(gh.issues).toEqual([]);
    expect(await reportOn(gh, { outcome: "moved" }, MAX_TRIES)).toEqual({ flagged: true });
    expect(gh.dispatches).toHaveLength(1);
    expect(gh.issues).toHaveLength(1);
  });

  it.each(["error", "made"] as const)(
    "a run that died (%s) is flagged, not silent",
    async (outcome) => {
      const gh = new GitHub();
      expect(await reportOn(gh, { outcome })).toEqual({ flagged: true });
      expect(gh.issues).toHaveLength(1);
    },
  );
});

it("staging-sync refuses a command missing what it needs", () => {
  expect(parseArgs(["report", "--state", "s", "--repo", REPO])).toMatchObject({
    command: "report",
  });
  expect(() => parseArgs(["land", "--state", "s", "--dir", "."])).toThrow(/needs --repo/);
  expect(() => parseArgs(["merge"])).toThrow(/usage/);
});

// ── the workflows ────────────────────────────────────────────────────────────────────

interface Step {
  name?: string;
  id?: string;
  if?: string;
  run?: string;
  uses?: string;
  env?: Record<string, string>;
  with?: Record<string, string>;
}
interface Workflow {
  on: Record<string, unknown>;
  env?: Record<string, string>;
  jobs: Record<
    string,
    {
      env?: Record<string, string>;
      steps: Step[];
      uses?: string;
      permissions: unknown;
      secrets?: unknown;
    }
  >;
}
const load = (file: string) => yaml.load(readFileSync(file, "utf8")) as Workflow;

describe("the staging-sync workflows", () => {
  const wf = load(workflowPath("staging-sync.yml"));
  const job = wf.jobs.sync!;
  const index = (what: (s: Step) => boolean) => {
    const i = job.steps.findIndex(what);
    expect(i).toBeGreaterThan(-1);
    return i;
  };

  it("no step that runs pnpm can see a token, and the app's is minted after the last of them", () => {
    const mint = index((s) => s.id === "app-token");
    const pnpm = job.steps.flatMap((s, i) =>
      /pnpm install|staging-sync\.mjs prepare/.test(s.run ?? "") ? [i] : [],
    );
    expect(pnpm).toHaveLength(2);
    expect(Math.max(...pnpm)).toBeLessThan(mint);
    for (const env of [wf.env, job.env, ...pnpm.map((i) => job.steps[i]!.env)])
      expect(JSON.stringify(env ?? {})).not.toMatch(/token|secrets/i);
    for (const s of job.steps.filter((x) => x.uses?.startsWith("actions/checkout@")))
      expect(s.with).toMatchObject({ "persist-credentials": false });
  });

  it("only a prepared merge mints the token and lands", () => {
    const land = index((s) => /staging-sync\.mjs land/.test(s.run ?? ""));
    for (const i of [index((s) => s.id === "app-token"), land])
      expect(job.steps[i]!.if).toBe("steps.prepare.outputs.outcome == 'made'");
    expect(job.steps[index((s) => /staging-sync\.mjs report/.test(s.run ?? ""))]!.if).toBe(
      "always()",
    );
  });

  it("every action is pinned to a commit", () => {
    for (const s of job.steps) if (s.uses) expect(s.uses).toMatch(/@[0-9a-f]{40}$/);
  });

  it("the site's copy runs on main alone and grants what the shared job asks for", () => {
    const site = load(
      join(import.meta.dirname, "../../docs/runbooks/staging-flow/staging-sync.yml"),
    );
    const caller = site.jobs["staging-sync"]!;
    expect(site.on.push).toEqual({ branches: ["main"] });
    expect(caller.uses).toBe(
      "reddoorla/reddoor-maintenance/.github/workflows/staging-sync.yml@main",
    );
    expect(caller.permissions).toEqual(job.permissions);
    expect(Object.keys(caller.secrets as object)).toEqual(["RENOVATE_APP_PRIVATE_KEY"]);
  });
});
