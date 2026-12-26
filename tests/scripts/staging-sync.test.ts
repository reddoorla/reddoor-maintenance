// scripts/staging-sync.mjs: `prepare` against a real git repo and the real pnpm, `land` and
// `report` against a small stateful GitHub that keeps PRs, issues and staging's tip, so a test
// asserts what is left there (what merged, how many PRs and issues are open).
import { describe, it, expect, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import yaml from "js-yaml";
import type { RunResult } from "../../scripts/land-prs.mjs";
import {
  APP,
  BRANCH_PREFIX,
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
  body: string;
  /** the head repository; null when its fork was deleted */
  repo: string | null;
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
  /** What `main` has that `staging` lacks, for a PR merged by something else. */
  missing = 1;
  /** `ci / ci` on the head, one answer per read; the last repeats. */
  ci: string[] = ["success"];
  /** Runs when the checks are read, for what happens while CI runs. */
  onChecks = () => {};
  merges: Record<string, string>[] = [];
  dispatches: Record<string, string>[] = [];
  pushes: string[] = [];
  /** the most bring-main PRs of this job's ever open at once */
  mostOpen = 0;
  calls: string[] = [];
  /** Calls that fail: the pattern, how often, and with what stderr. */
  fail: { re: RegExp; times: number; stderr: string }[] = [];
  #next = 100;

  pr(over: Partial<FakePr>) {
    const pr: FakePr = {
      number: this.#next++,
      ref: "staging-sync/1-1",
      user: APP,
      sha: "e".repeat(40),
      body: `Brings main into staging as ${"e".repeat(40)}`,
      repo: REPO,
      state: "open",
      merged: false,
      ...over,
    };
    this.prs.push(pr);
    return pr;
  }
  open = () => this.prs.filter((p) => p.state === "open");

  run = async (cmd: string, args: string[]): Promise<RunResult> => {
    const line = [cmd, ...args].join(" ");
    this.calls.push(line);
    const failing = this.fail.find((f) => f.times > 0 && f.re.test(line));
    if (failing) {
      failing.times--;
      return { code: 1, stdout: "", stderr: failing.stderr };
    }
    if (cmd === "git") {
      expect(args).toContain("push");
      this.pushes.push(args.at(-1)!);
      // the checkout keeps no credentials, so `origin` could not be pushed to
      expect(args).toContain("credential.helper=!gh auth git-credential");
      expect(args).toContain(`https://github.com/${REPO}.git`);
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
    body: p.body,
    state: p.state,
    merged: p.merged,
    draft: false,
    mergeable_state: "clean",
    merge_commit_sha: "f".repeat(40),
    user: { login: p.user },
    head: { ref: p.ref, sha: p.sha, repo: p.repo === null ? null : { full_name: p.repo } },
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
      return this.#view(this.pr({ ref: f.head!, sha: HEAD, body: f.body! }));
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
    if (/^DELETE git\/refs\/heads\//.test(at)) return null; // land-prs.mjs, after a merge
    if (/^GET compare\/main\.\.\./.test(at))
      return { status: "ahead", total_commits: 1, commits: [{ sha: HEAD }] };
    if (at === `GET compare/staging...${MAIN}`) return { ahead_by: this.missing };
    if (/^GET compare\/staging\.\.\./.test(at))
      return { status: "ahead", total_commits: 2, commits: [{ sha: MAIN }, { sha: HEAD }] };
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
    if (/^GET commits\/\w+$/.test(at))
      return { commit: { committer: { date: "2026-12-26T00:00:00Z" } } };
    if (/^GET issues\?creator=app%2Fgithub-actions&state=open&/.test(at))
      return this.issues
        .filter((i) => i.state === "open" && i.user === "github-actions[bot]")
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
    sleep: async () => {},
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
/** The CLI, as the workflow runs it. */
const cli = (args: string[], env: Record<string, string> = {}) =>
  spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: "utf8",
    env: { ...process.env, ...env },
  });

describe("staging-sync prepare", () => {
  it("does nothing when main is already in staging", async () => {
    const dir = site({}, { "new.txt": "staging\n" });
    expect(await prep(dir)).toEqual({ outcome: "synced" });
    expect(git(dir, "branch", "--list", "staging-sync/*")).toBe("");
  });

  it("makes a merge commit of staging and main", async () => {
    const dir = site({ "a.txt": "main\n" }, { "b.txt": "staging\n" });
    const s = await prep(dir);
    expect(s).toMatchObject({ outcome: "made", branch: "staging-sync/7-1" });
    expect(git(dir, "rev-list", "--parents", "-1", s.sha!)).toBe(
      [s.sha, s.staging, s.main].join(" "),
    );
  });

  it("reads the branches, not a tag of the same short name", async () => {
    const dir = site({ "a.txt": "main\n" }, { "b.txt": "staging\n" });
    const [main, staging] = ["main", "staging"].map((b) => git(dir, "rev-parse", b));
    git(dir, "tag", "origin/main", "staging");
    git(dir, "tag", "origin/staging", "main");
    expect(await prep(dir)).toMatchObject({ outcome: "made", main, staging });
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

  // git quotes the second name, so there the sha is not at the end
  it.each([
    ["b", "b"],
    ["café", String.raw`"caf\303\251"`],
  ])("a file %s that is a folder on staging is named without main's sha", async (name, shown) => {
    const dir = site({ [name]: "main\n" }, {});
    git(dir, "checkout", "-q", "staging");
    mkdirSync(join(dir, name));
    writeFileSync(join(dir, name, "index.txt"), "staging\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "a folder");
    git(dir, "update-ref", "refs/remotes/origin/staging", "staging");
    git(dir, "checkout", "-q", "main");
    expect(await prep(dir)).toEqual({
      outcome: "conflict",
      detail: `main and staging conflict in: ${shown}`,
    });
  });

  it("a conflict's list does not depend on the order or the shas git gives", async () => {
    const [a, b] = ["a", "f"].map((c) => c.repeat(40));
    const list = async (files: string[]) =>
      (
        await prepare({
          dir: "/site",
          branch: "b",
          bringMain: () => ({ status: "conflict", files }),
        })
      ).detail;
    expect(await list([`s~${a}`, "s~HEAD", "t"])).toBe(
      "main and staging conflict in: s, s~HEAD, t",
    );
    expect(await list(["s~HEAD", `s~${b}_0`, "s", "t"])).toBe(
      await list([`s~${a}`, "s~HEAD", "t"]),
    );
  });

  it("a lockfile that went backwards is a person's, like a conflict", async () => {
    const regressed = { name: "cookie", side: "staging" as const, had: "2.0.2", merged: "2.0.1" };
    const s = await prepare({
      dir: "/site",
      branch: "b",
      bringMain: () => ({ status: "regressed", regressions: [regressed], seeds: [], skipped: [] }),
    });
    expect(s).toEqual({
      outcome: "conflict",
      detail: expect.stringContaining("cookie 2.0.2 (staging) -> 2.0.1"),
    });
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
    // the runbook sends a person here for --base-tip
    expect(gh.prs[0]!.body).toContain(STAGING);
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
    // somebody may have pushed a fix there a moment ago
    expect(gh.calls.filter((c) => /DELETE/.test(c))).toEqual([]);
  });

  it("somebody's fix, pushed while CI ran, survives staging moving", async () => {
    const gh = new GitHub();
    gh.ci = ["pending", "success"];
    gh.onChecks = () => {
      gh.prs[0]!.sha = "9".repeat(40);
      gh.tip = MOVED;
    };
    expect(await landOn(gh)).toMatchObject({ outcome: "blocked", pr: 100 });
    expect(gh.merges).toEqual([]);
    expect(gh.open()).toHaveLength(1);
  });

  it.each([
    ["with main in it is level", 0, "landed"],
    ["without main (a squash) is brought again by another run", 1, "moved"],
  ])("a PR merged by something else %s", async (_, missing, outcome) => {
    const gh = new GitHub();
    gh.missing = missing;
    gh.ci = ["pending", "success"];
    gh.onChecks = () => {
      Object.assign(gh.prs[0]!, { state: "closed", merged: true });
      gh.tip = MOVED;
    };
    expect(await landOn(gh)).toMatchObject({ outcome });
    expect(gh.calls.filter((c) => /comments/.test(c))).toEqual([]);
  });

  it("a push GitHub refuses opens no PR", async () => {
    const gh = new GitHub();
    gh.fail = [{ re: /^git /, times: 1, stderr: "refusing to allow a GitHub App" }];
    await expect(landOn(gh)).rejects.toThrow(/refusing to allow/);
    expect(gh.prs).toEqual([]);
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
    ["one whose head is main itself", { ref: "main", user: "tucksravin" }],
    ["this job's, with somebody's commit on it,", { sha: "9".repeat(40) }],
  ])("opens no second PR while %s bring-main PR is open", async (_, over) => {
    const gh = new GitHub();
    const theirs = gh.pr(over);
    expect(await landOn(gh)).toMatchObject({ outcome: "blocked", pr: theirs.number });
    expect(gh.open()).toEqual([theirs]);
    expect(gh.pushes).toEqual([]);
  });

  it.each([
    ["an unrelated PR into staging", { ref: "claude/menu-keyboard", user: "tucksravin" }],
    ["a stranger's fork", { ref: "main", user: "stranger", repo: "stranger/a-site" }],
    ["a deleted fork", { ref: "bring-main", user: "stranger", repo: null }],
    ["someone else's PR under the job's prefix", { user: "tucksravin" }],
  ])("%s does not hold it, and is left alone", async (_, over) => {
    const gh = new GitHub();
    const theirs = gh.pr(over);
    expect(await landOn(gh)).toMatchObject({ outcome: "landed" });
    expect(gh.open()).toEqual([theirs]);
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

  it("a conflict in other files is a new reason; another error after an error is not", async () => {
    const gh = new GitHub();
    await reportOn(gh, { ...CONFLICT, detail: `${CONFLICT.detail}, z.txt` });
    await reportOn(gh, CONFLICT);
    expect(gh.issues[0]!.comments).toHaveLength(1);
    for (const n of [20261001, 20261002])
      await reportOn(gh, { ...CONFLICT, detail: `main and staging conflict in: static/${n}.jpg` });
    expect(gh.issues[0]!.comments).toHaveLength(3);
    for (const n of [141, 142, 143])
      await reportOn(gh, { outcome: "error", detail: `gh api pulls/${n}: HTTP 500` });
    expect(gh.issues[0]!.comments).toHaveLength(4);
    await reportOn(gh, CONFLICT);
    expect(gh.issues[0]!.comments).toHaveLength(5);
    // as GitHub's editor saves it
    gh.issues[0]!.body = gh.issues[0]!.body.replaceAll("\n", "\r\n");
    await reportOn(gh, CONFLICT);
    expect(gh.issues[0]!.comments).toHaveLength(5);
  });

  it("the same red check on a new PR each time is one reason", async () => {
    const gh = new GitHub();
    gh.ci = ["failure"];
    for (const sha of ["1", "2", "3"]) {
      const s = await landOn(gh);
      await reportOn(gh, { ...s, detail: s.detail!.replace("ccccccc", sha.repeat(7)) });
    }
    expect(gh.prs).toHaveLength(3);
    expect(gh.issues).toHaveLength(1);
    expect(gh.issues[0]!.comments).toEqual([]);
    expect(gh.issues[0]!.body).toContain(`PR: #${gh.prs[2]!.number}`);
  });

  it("a read that fails in transport is tried again; a dispatch that fails is flagged", async () => {
    const gh = new GitHub();
    gh.fail = [
      { re: /api repos\/\S+\/issues\?/, times: 2, stderr: "gh: HTTP 502" },
      { re: /dispatches/, times: 1, stderr: "gh: HTTP 502" },
    ];
    expect(await reportOn(gh, { outcome: "moved" })).toEqual({ flagged: true });
    expect(gh.issues).toHaveLength(1);
    expect(gh.calls.filter((c) => /dispatches/.test(c))).toHaveLength(1);
  });

  it.each(["synced", "landed"] as const)(
    "%s closes the flag, and only the job's own",
    async (outcome) => {
      const gh = new GitHub();
      await reportOn(gh, CONFLICT);
      gh.issues.push({ ...gh.issues[0]!, number: 1, user: "someone" });
      gh.issues.push({ ...gh.issues[0]!, number: 2, title: "Another job's issue" });
      expect(await reportOn(gh, { outcome })).toEqual({ flagged: false });
      expect(gh.issues.map((i) => i.state)).toEqual(["closed", "open", "open"]);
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

describe("staging-sync from the command line", () => {
  /** A `gh` that logs its calls and answers a list with `[]` and anything else with `{"number":1}`. */
  function bin(ghExit = 0) {
    const dir = mkdtempSync(join(tmpdir(), "staging-sync-bin-"));
    roots.push(dir);
    const log = join(dir, "log");
    writeFileSync(
      join(dir, "gh"),
      `#!/bin/sh\necho "$@" >> "${log}"\n[ ${ghExit} = 0 ] || { echo "gh: no (HTTP 404)" >&2; exit ${ghExit}; }\ncase "$2" in *per_page*) echo '[]';; *) echo '{"number":1}';; esac\n`,
    );
    chmodSync(join(dir, "gh"), 0o755);
    const state = join(dir, "state.json");
    const go = (command: string, s: State, env: Record<string, string> = {}) => {
      writeFileSync(state, JSON.stringify(s));
      const args = [command, "--state", state, "--repo", REPO];
      const r = cli(command === "land" ? [...args, "--dir", dir] : args, {
        PATH: `${dir}:${process.env.PATH}`,
        GITHUB_WORKFLOW_REF: `${REPO}/.github/workflows/staging-sync.yml@refs/heads/main`,
        ...env,
      });
      return { status: r.status, calls: readFileSync(log, "utf8"), state: readState(state) };
    };
    return go;
  }

  it("report: a flag is a red run, level is a green one", () => {
    expect(bin()("report", CONFLICT).status).toBe(1);
    expect(bin()("report", { outcome: "synced" }).status).toBe(0);
  });

  it("report: moved dispatches the site's own workflow, and TRIES ends it", () => {
    const first = bin()("report", { outcome: "moved" }, { TRIES: "1" });
    expect(first.status).toBe(0);
    expect(first.calls).toContain("actions/workflows/staging-sync.yml/dispatches");
    expect(first.calls).toContain("inputs[tries]=2");
    const last = bin()("report", { outcome: "moved" }, { TRIES: String(MAX_TRIES) });
    expect(last.status).toBe(1);
    expect(last.calls).not.toContain("dispatches");
  });

  it("land: a crash is red and leaves its error for report", () => {
    const r = bin(1)("land", MADE);
    expect(r.status).toBe(1);
    expect(r.state).toMatchObject({
      outcome: "error",
      detail: expect.stringContaining("HTTP 404"),
    });
  });

  it("report runs without an install: it loads nothing outside Node until prepare", () => {
    for (const f of ["staging-sync.mjs", "land-prs.mjs", "lib/cli.mjs"]) {
      const source = readFileSync(join(SCRIPT, "..", f), "utf8");
      for (const m of source.matchAll(/^(?:import|\}) .*from "([^"]+)";$/gm))
        expect(
          ["./land-prs.mjs", "./lib/cli.mjs"].includes(m[1]!) || m[1]!.startsWith("node:"),
        ).toBe(true);
    }
  });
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
      concurrency?: unknown;
      with?: unknown;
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

  it("wires what the script relies on", () => {
    const step = (re: RegExp) => job.steps[index((s) => re.test(s.run ?? ""))]!;
    const [site, scripts] = job.steps.filter((s) => s.uses?.startsWith("actions/checkout@"));
    // main's live tip with all of its history, never the event's commit
    expect(site!.with).toMatchObject({ path: "site", ref: "main", "fetch-depth": 0 });
    expect(scripts!.with).toMatchObject({ ref: "${{ job.workflow_sha }}" });
    expect(step(/prepare/).run).toContain(`--branch "${BRANCH_PREFIX}`);
    // GITHUB_TOKEN's PR would start no CI; the app's token covers this repo alone
    expect(step(/ land /).env).toEqual({ GH_TOKEN: "${{ steps.app-token.outputs.token }}" });
    const mint = job.steps[index((s) => s.id === "app-token")]!.with!;
    expect(mint).toMatchObject({
      "permission-contents": "write",
      "permission-pull-requests": "write",
      "permission-workflows": "write",
      "permission-checks": "read",
      "permission-statuses": "read",
    });
    expect(Object.keys(mint)).not.toContain("owner");
    expect(Object.keys(mint)).not.toContain("repositories");
    expect(step(/report/).env).toEqual({
      GH_TOKEN: "${{ github.token }}",
      TRIES: "${{ inputs.tries }}",
    });
    expect(job.permissions).toEqual({ contents: "read", issues: "write", actions: "write" });
    expect(job.concurrency).toEqual({
      group: "staging-sync-${{ github.repository }}",
      "cancel-in-progress": false,
    });
  });

  it("every action is pinned to a commit", () => {
    for (const s of job.steps) if (s.uses) expect(s.uses).toMatch(/@[0-9a-f]{40}$/);
  });

  it("the site's copy runs on main alone and grants what the shared job asks for", () => {
    const site = load(
      join(import.meta.dirname, "../../docs/runbooks/staging-flow/staging-sync.yml"),
    );
    const caller = site.jobs["staging-sync"]!;
    expect(Object.keys(site.on)).toEqual(["push", "workflow_dispatch"]);
    expect(site.on.push).toEqual({ branches: ["main"] });
    expect(caller.uses).toBe(
      "reddoorla/reddoor-maintenance/.github/workflows/staging-sync.yml@main",
    );
    expect(site.on).toHaveProperty("workflow_dispatch.inputs.tries");
    expect(caller.with).toEqual({ tries: "${{ inputs.tries || '1' }}" });
    expect(caller.permissions).toEqual(job.permissions);
    expect(Object.keys(caller.secrets as object)).toEqual(["RENOVATE_APP_PRIVATE_KEY"]);
  });
});
