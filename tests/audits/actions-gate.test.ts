import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, it, expect } from "vitest";
import {
  actionsGateVerdict,
  contextFromJob,
  GITHUB_ACTIONS_APP_ID,
  MAIN_GATE_PREVIOUS_BLOB,
  MAIN_GATE_TEMPLATE_BLOB,
  MAIN_GATE_TEMPLATE_PATH,
  parseWorkflow,
  pushReach,
  startVerdict,
  startVerdictPerBranch,
  triggerTakesBase,
  type ActionsGateDeps,
  type PosterEvent,
  type RequiredCheck,
  type TriggerFilter,
  type WorkflowFile,
  type WorkflowRun,
  type WorkflowState,
} from "../../src/audits/actions-gate.js";
import { ESPADA_MAIN_GATE_RUNS, MAIN_GATE_TEMPLATE_TEXT } from "../fixtures/actions-gate/espada.js";

/** reddoorla/espada's real main-gate runs (see the fixture's `source`). The
 *  readings #2337 asks for are cuts of that one history:
 *   - 12-05: up to the probe run that was still startup_failure at 11:00am PT;
 *   - 12-06: up to the first re-triggered PRs after the org policy landed;
 *   - 12-06 evening: up to a burst of Dependabot PRs the gate refuses (failure);
 *   - today: everything, the newest a Renovate PR it passed at 8:53pm PT 12-06. */
const ALL_RUNS = ESPADA_MAIN_GATE_RUNS;
const upTo = (iso: string) => ALL_RUNS.filter((r) => r.createdAt <= iso);
const RUNS_1205 = upTo("2026-12-05T19:00:58Z");
const RUNS_1206 = upTo("2026-12-06T17:13:05Z");
const RUNS_REFUSED = upTo("2026-12-06T19:38:27Z");
const PROBE_1205 = "https://github.com/reddoorla/espada/actions/runs/47557084647";

const TEMPLATE = MAIN_GATE_TEMPLATE_TEXT;
const CI_YML = `name: ci
on:
  pull_request:
  push:
    branches: [main, staging]
jobs:
  ci:
    uses: reddoorla/.github/.github/workflows/ci.yml@c714d9e472885bbf66f386e9f056a16aab7986d2 # v1.4.2
`;
const ESPADA_REQUIRED: RequiredCheck[] = [
  { context: "ci / ci", integrationId: null },
  { context: "main-gate", integrationId: GITHUB_ACTIONS_APP_ID },
];
const run = (
  conclusion: string,
  createdAt: string,
  headBranch = "b",
  url = `u-${createdAt}`,
): WorkflowRun => ({ conclusion, createdAt, url, headBranch });
const OK_RUN: WorkflowRun = run("success", "2026-12-07T04:00:00Z", "renovate/x", "u-ci");
const ESPADA_FILES = [
  { path: ".github/workflows/ci.yml", sha: "61b6a333", text: CI_YML },
  { path: ".github/workflows/main-gate.yml", sha: MAIN_GATE_TEMPLATE_BLOB, text: TEMPLATE },
];

function fakeDeps(opts: {
  files?: Array<WorkflowFile & { text: string | null | Error }>;
  required?: RequiredCheck[];
  /** Keyed `file:event`. */
  runs?: Record<string, WorkflowRun[] | Error>;
  states?: Record<string, WorkflowState | Error>;
  throwOn?: "list" | "required";
  /** Files on a branch other than the default; `text` as in `files`. */
  otherFiles?: Record<string, Array<WorkflowFile & { text: string | null | Error }> | Error>;
  /** Open PRs into the default branch: number to the check runs on its head. */
  pulls?: Record<number, string[]> | Error;
  /** The repo's default branch; every fixture but the round-14 ones is on `main`. */
  defaultBranch?: string;
}): ActionsGateDeps & { runReads: string[]; healthReads: string[] } {
  const files = opts.files ?? ESPADA_FILES;
  const runReads: string[] = [];
  const healthReads: string[] = [];
  return {
    runReads,
    healthReads,
    defaultBranch: async () => opts.defaultBranch ?? "main",
    requiredStatusChecks: async () => {
      if (opts.throwOn === "required") throw new Error("rules read refused (HTTP 403)");
      return opts.required ?? ESPADA_REQUIRED;
    },
    listWorkflowFiles: async (_repo, ref) => {
      if (ref !== undefined) {
        const there = opts.otherFiles?.[ref] ?? [];
        if (there instanceof Error) throw there;
        return there.map(({ path, sha }) => ({ path, sha }));
      }
      if (opts.throwOn === "list") throw new Error("contents read refused (HTTP 403)");
      return files.map(({ path, sha }) => ({ path, sha }));
    },
    openPullsInto: async () => {
      if (opts.pulls instanceof Error) throw opts.pulls;
      return Object.keys(opts.pulls ?? {}).map((n) => ({ number: Number(n), headSha: `sha${n}` }));
    },
    checkRunNames: async (_repo, sha) =>
      (opts.pulls as Record<number, string[]>)[Number(sha.slice(3))]!,
    repoTextFile: async (_repo, path, ref) => {
      const there = ref === undefined ? files : (opts.otherFiles?.[ref] ?? []);
      if (there instanceof Error) throw there;
      const text = there.find((f) => f.path === path)?.text ?? null;
      if (text instanceof Error) throw text;
      return text;
    },
    workflowState: async (_repo, file) => {
      healthReads.push(file);
      const state = opts.states?.[file] ?? { present: true, state: "active" };
      if (state instanceof Error) throw state;
      return state;
    },
    workflowRuns: async (_repo, file, event: PosterEvent) => {
      const key = `${file}:${event}`;
      runReads.push(key);
      const hit = (opts.runs ?? {})[key];
      if (hit instanceof Error) throw hit;
      if (hit === undefined) throw new Error(`fixture has no runs for ${key}`);
      return hit;
    },
  };
}
const TODAY_RUNS = {
  "ci.yml:pull_request": [OK_RUN],
  "main-gate.yml:pull_request_target": ALL_RUNS,
};

describe("the main-gate template blob", () => {
  it("is the git blob of the runbook template, in full", () => {
    // A template edit that forgets the constant would read all 16 repos as
    // drifted (or a drifted copy as clean); this names the constant to change.
    const bytes = readFileSync(new URL(`../../${MAIN_GATE_TEMPLATE_PATH}`, import.meta.url));
    const blob = createHash("sha1")
      .update(Buffer.concat([Buffer.from(`blob ${bytes.length}\0`), bytes]))
      .digest("hex");
    expect(MAIN_GATE_TEMPLATE_BLOB).toBe(blob);
    expect(MAIN_GATE_TEMPLATE_BLOB).toHaveLength(40);
  });
});

describe("startVerdict (release-health's verdict, on real espada runs)", () => {
  it("reads 12-05 red: the newest decisive run is the probe's startup_failure", () => {
    const v = startVerdict(RUNS_1205);
    expect(v.state).toBe("startup_failure");
    expect(v.state !== "no_runs" && v.run.url).toBe(PROBE_1205);
  });

  it("reads the 12-06 recovery clean, with 21 startup_failures older in the capture", () => {
    expect(RUNS_1206.filter((r) => r.conclusion === "startup_failure").length).toBe(21);
    const v = startVerdict(RUNS_1206);
    expect(v.state === "starts" && v.run.conclusion).toBe("success");
  });

  it("reads a refused Dependabot PR clean: failure means the gate started", () => {
    const v = startVerdict(RUNS_REFUSED);
    expect(v.state === "starts" && v.run.conclusion).toBe("failure");
  });

  it("reads today clean", () => {
    const v = startVerdict(ALL_RUNS);
    expect(v.state === "starts" && v.run.conclusion).toBe("success");
  });

  it("does not trust the page order", () => {
    expect(startVerdict([...RUNS_1206].reverse()).state).toBe("starts");
    expect(startVerdict([...RUNS_1205].reverse()).state).toBe("startup_failure");
  });

  it("skips cancelled and skipped runs past to the newest decisive one", () => {
    const runs = [
      run("cancelled", "2026-12-06T03:00:00Z"),
      run("skipped", "2026-12-06T02:00:00Z"),
      run("startup_failure", "2026-12-06T01:00:00Z"),
    ];
    expect(startVerdict(runs)).toEqual({ state: "startup_failure", run: runs[2] });
  });

  it("reports a window with no verdict, and no runs at all, as their own states", () => {
    const cancelled = [run("cancelled", "2026-12-06T03:00:00Z")];
    expect(startVerdict(cancelled)).toEqual({
      state: "no_verdict",
      completed: 1,
      run: cancelled[0],
    });
    expect(startVerdict([])).toEqual({ state: "no_runs" });
  });
});

describe("startVerdictPerBranch (pull_request runs use each PR's own copy)", () => {
  it("one PR branch that breaks the file is not red while another branch starts after it broke", () => {
    const runs = [
      run("startup_failure", "2026-12-06T03:00:00Z", "claude/broke-ci"),
      run("success", "2026-12-06T02:45:00Z", "renovate/main-all-minor-patch"),
      run("startup_failure", "2026-12-06T02:30:00Z", "claude/broke-ci"),
    ];
    expect(startVerdictPerBranch(runs)).toEqual({
      state: "starts",
      run: runs[1],
      past: { run: runs[0], since: "2026-12-06T02:30:00Z" },
    });
  });

  it("is red when the two most recent branches both cannot start", () => {
    const two = [
      run("startup_failure", "2026-12-06T03:00:00Z", "a"),
      run("startup_failure", "2026-12-06T02:00:00Z", "b"),
      run("success", "2026-12-05T02:00:00Z", "c"),
    ];
    expect(startVerdictPerBranch(two)).toEqual({ state: "startup_failure", run: two[0] });
  });

  it("one branch failing for days is not cleared by a success from before it broke", () => {
    // Renovate re-runs one branch daily: three failures are one branch's vote,
    // and a success on another branch before the first of them predates the break.
    const runs = [
      run("startup_failure", "2026-12-06T11:50:00Z", "renovate/main-all-minor-patch"),
      run("startup_failure", "2026-12-05T11:50:00Z", "renovate/main-all-minor-patch"),
      run("startup_failure", "2026-12-04T11:50:00Z", "renovate/main-all-minor-patch"),
      run("success", "2026-12-03T11:50:00Z", "renovate/main-all-minor-patch"),
      run("success", "2026-11-20T00:00:00Z", "claude/old-branch"),
    ];
    expect(startVerdictPerBranch(runs)).toEqual({
      state: "one_branch",
      run: runs[0],
      since: "2026-12-04T11:50:00Z",
    });
    const only = [run("startup_failure", "2026-12-06T03:00:00Z", "a")];
    expect(startVerdictPerBranch(only)).toEqual({
      state: "one_branch",
      run: only[0],
      since: "2026-12-06T03:00:00Z",
    });
  });

  it("keeps runs with no head branch apart from named ones", () => {
    const runs = [
      run("startup_failure", "2026-12-06T03:00:00Z", "a"),
      { ...run("startup_failure", "2026-12-06T02:00:00Z"), headBranch: null },
    ];
    expect(startVerdictPerBranch(runs).state).toBe("startup_failure");
  });

  it("judges each branch by its own newest decisive run, past cancelled ones", () => {
    const runs = [
      run("cancelled", "2026-12-06T04:00:00Z", "a"),
      run("success", "2026-12-06T03:00:00Z", "a"),
      run("startup_failure", "2026-12-06T02:00:00Z", "b"),
    ];
    expect(startVerdictPerBranch(runs)).toEqual({ state: "starts", run: runs[1] });
    expect(startVerdictPerBranch([run("cancelled", "2026-12-06T04:00:00Z")]).state).toBe(
      "no_verdict",
    );
    expect(startVerdictPerBranch([])).toEqual({ state: "no_runs" });
  });
});

const events = (text: string) => Object.keys(parseWorkflow(text)?.triggers ?? {});

describe("parseWorkflow", () => {
  it("reads all three shapes of on:", () => {
    expect(events("on: pull_request_target\njobs: {}\n")).toEqual(["pull_request_target"]);
    expect(events("on: [push, pull_request_target]\n")).toEqual(["push", "pull_request_target"]);
    expect(events(TEMPLATE)).toEqual(["pull_request_target"]);
    expect(events(CI_YML)).toEqual(["pull_request", "push"]);
  });

  it("reads each event's types, branch and path filters", () => {
    expect(parseWorkflow(TEMPLATE)?.triggers.pull_request_target).toEqual({
      branches: ["main"],
      branchesIgnore: undefined,
      types: ["opened", "reopened", "synchronize", "edited", "labeled", "unlabeled"],
      paths: false,
    });
    expect(parseWorkflow("on:\n  pull_request:\n    paths-ignore: [docs/**]\n")?.triggers).toEqual({
      pull_request: {
        branches: undefined,
        branchesIgnore: undefined,
        types: undefined,
        paths: true,
      },
    });
  });

  it("names jobs by name: (a number included), else by id, and leaves out expression names", () => {
    const wf = parseWorkflow(
      "on: push\njobs:\n  a:\n    name: Build site\n  b: {}\n  c:\n    name: ${{ matrix.os }}\n  d:\n    name: 2024\n",
    );
    expect(wf?.jobs.map((j) => j.name)).toEqual(["Build site", "b", "2024"]);
    expect(parseWorkflow(TEMPLATE)?.jobs.map((j) => j.name)).toEqual(["main-gate"]);
  });

  it("is null for a file that is not a YAML mapping", () => {
    expect(parseWorkflow("on: [unclosed\n")).toBeNull();
    expect(parseWorkflow("- a list\n")).toBeNull();
  });
});

describe("contextFromJob", () => {
  const plain = (name: string) => ({ name, calls: false, matrix: false });
  it("matches a job, a reusable-workflow call and a matrix leg, and nothing looser", () => {
    expect(contextFromJob("main-gate", plain("main-gate"))).toBe(true);
    expect(contextFromJob("ci / ci", { ...plain("ci"), calls: true })).toBe(true);
    expect(contextFromJob("test (24)", { ...plain("test"), matrix: true })).toBe(true);
    expect(contextFromJob("cinder", { name: "ci", calls: true, matrix: true })).toBe(false);
    expect(contextFromJob("main-gate", { name: "main", calls: true, matrix: true })).toBe(false);
  });

  it("matches `X / Y` only to a reusable call and `X (vals)` only to a matrix job (#2353)", () => {
    expect(contextFromJob("ci / ci", plain("ci"))).toBe(false);
    expect(contextFromJob("ci / ci", { ...plain("ci"), matrix: true })).toBe(false);
    expect(contextFromJob("test (24)", plain("test"))).toBe(false);
    expect(contextFromJob("test (24)", { ...plain("test"), calls: true })).toBe(false);
  });
});

describe("triggerTakesBase (a pull request trigger's branch filter, on the PR's base)", () => {
  it("reads branches, branches-ignore, globs and a later ! override", () => {
    const f = (o: Partial<TriggerFilter>): TriggerFilter => ({ paths: false, ...o });
    expect(triggerTakesBase(f({}), "main")).toBe(true);
    expect(triggerTakesBase(f({ branches: ["main", "staging"] }), "main")).toBe(true);
    expect(triggerTakesBase(f({ branches: ["staging"] }), "main")).toBe(false);
    expect(triggerTakesBase(f({ branchesIgnore: ["main"] }), "main")).toBe(false);
    expect(triggerTakesBase(f({ branchesIgnore: ["release/*"] }), "main")).toBe(true);
    expect(triggerTakesBase(f({ branches: ["*"] }), "main")).toBe(true);
    expect(triggerTakesBase(f({ branches: ["*"] }), "release/1")).toBe(false);
    expect(triggerTakesBase(f({ branches: ["**"] }), "release/1")).toBe(true);
    expect(triggerTakesBase(f({ branches: ["ma*", "!main"] }), "main")).toBe(false);
    expect(triggerTakesBase(f({ branches: ["m.in"] }), "main")).toBe(false);
    expect(triggerTakesBase(f({ branches: ["mai[n]"] }), "main")).toBeNull();
  });
});

describe("pushReach (which PR head branches a push trigger runs on)", () => {
  it("reads branches, branches-ignore and tags with the same matcher, keeping the base out", () => {
    const f = (o: Partial<TriggerFilter>): TriggerFilter => ({ paths: false, ...o });
    expect(pushReach(undefined, "main")).toEqual({ kind: "none" });
    expect(pushReach(f({}), "main")).toEqual({ kind: "every" });
    expect(pushReach(f({ tags: true }), "main")).toEqual({ kind: "none" });
    expect(pushReach(f({ tags: true, branches: ["staging"] }), "main")).toEqual({
      kind: "some",
      heads: "staging",
    });
    expect(pushReach(f({ branches: ["main", "staging", "!staging"] }), "main")).toEqual({
      kind: "none",
    });
    expect(pushReach(f({ branches: ["staging", "main", "dev"] }), "main")).toEqual({
      kind: "some",
      heads: "staging, dev",
    });
    expect(pushReach(f({ branches: ["**", "!main"] }), "main")).toEqual({ kind: "every" });
    expect(pushReach(f({ branches: ["**", "!dev"] }), "main").kind).toBe("some");
    expect(pushReach(f({ branches: ["*"] }), "main").kind).toBe("some");
    expect(pushReach(f({ branchesIgnore: [] }), "main")).toEqual({ kind: "every" });
    expect(pushReach(f({ branchesIgnore: ["main"] }), "main")).toEqual({ kind: "every" });
    expect(pushReach(f({ branchesIgnore: ["**"] }), "main")).toEqual({ kind: "none" });
    expect(pushReach(f({ branchesIgnore: ["**", "!feature/**"] }), "main").kind).toBe("some");
    expect(pushReach(f({ branchesIgnore: ["dev"] }), "main")).toEqual({
      kind: "some",
      heads: "branches not matching dev",
    });
    expect(pushReach(f({ branches: ["fix-?"] }), "main")).toEqual({ kind: "unknown" });
  });

  it("reads a later ** or !** as resetting the list, and ignoring all but the base as none", () => {
    const f = (o: Partial<TriggerFilter>): TriggerFilter => ({ paths: false, ...o });
    expect(pushReach(f({ branches: ["**", "!dev", "**"] }), "main")).toEqual({ kind: "every" });
    expect(pushReach(f({ branchesIgnore: ["**", "!feature/**", "**"] }), "main")).toEqual({
      kind: "none",
    });
    expect(pushReach(f({ branchesIgnore: ["**", "!main"] }), "main")).toEqual({ kind: "none" });
    expect(pushReach(f({ branches: ["**", "!**"] }), "main")).toEqual({ kind: "none" });
    expect(pushReach(f({ branches: ["**", "!**", "staging"] }), "main")).toEqual({
      kind: "some",
      heads: "staging",
    });
    expect(pushReach(f({ branchesIgnore: ["**", "!**"] }), "main")).toEqual({ kind: "every" });
    expect(pushReach(f({ branchesIgnore: ["!dev"] }), "main")).toEqual({ kind: "every" });
  });

  it("is read from push alone: tags on another event mean nothing", () => {
    expect(parseWorkflow("on:\n  push:\n    tags-ignore: [v1]\n")?.triggers.push?.tags).toBe(true);
    expect(
      parseWorkflow("on:\n  pull_request:\n    tags: [v1]\n")?.triggers.pull_request?.tags,
    ).toBeUndefined();
  });
});

describe("actionsGateVerdict", () => {
  it("12-05: one gap line naming the check, the workflow and the run", async () => {
    const deps = fakeDeps({
      runs: { "ci.yml:pull_request": [OK_RUN], "main-gate.yml:pull_request_target": RUNS_1205 },
    });
    const v = await actionsGateVerdict("reddoorla/espada", deps);
    expect(v.gaps).toHaveLength(1);
    expect(v.gaps[0]).toMatch(
      /^required check "main-gate" cannot start: the newest decisive pull_request_target run of \.github\/workflows\/main-gate\.yml is startup_failure/,
    );
    expect(v.gaps[0]).toContain(PROBE_1205);
    expect(v.notes).toEqual([
      'required check "ci / ci" starts (ci.yml on pull_request: newest success 2026-12-07)',
    ]);
  });

  it("today: clean, with both checks shown passing, each read on its PR event only", async () => {
    const deps = fakeDeps({ runs: TODAY_RUNS });
    const v = await actionsGateVerdict("reddoorla/espada", deps);
    expect(v.gaps).toEqual([]);
    expect(v.notes).toEqual([
      'required check "ci / ci" starts (ci.yml on pull_request: newest success 2026-12-07)',
      'required check "main-gate" starts (main-gate.yml on pull_request_target: newest success 2026-12-07)',
    ]);
    // ci.yml also runs on push; push runs say nothing about whether a PR's check posts.
    expect(deps.runReads).toEqual(["ci.yml:pull_request", "main-gate.yml:pull_request_target"]);
  });

  it("a job of the same name in a workflow that never runs on a PR is not a producer", async () => {
    // Live on reddoor-maintenance: required `build` is a job in ci.yml and in the
    // dispatch-only fleet-prismic-sync.yml.
    const deps = fakeDeps({
      files: [
        {
          path: ".github/workflows/ci.yml",
          sha: "1",
          text: "on: pull_request\njobs:\n  build: {}\n",
        },
        {
          path: ".github/workflows/sync.yml",
          sha: "2",
          text: "on:\n  workflow_dispatch:\n  schedule:\n    - cron: '0 3 * * *'\njobs:\n  build: {}\n",
        },
      ],
      required: [{ context: "build", integrationId: GITHUB_ACTIONS_APP_ID }],
      runs: { "ci.yml:pull_request": [OK_RUN] },
    });
    const v = await actionsGateVerdict("reddoorla/reddoor-maintenance", deps);
    expect(v.gaps).toEqual([]);
    expect(deps.runReads).toEqual(["ci.yml:pull_request"]);
    expect(deps.healthReads).toEqual(["ci.yml"]); // sync.yml is never judged as a poster
  });

  it("a required check only a non-PR workflow posts is a gap, not silence", async () => {
    const v = await actionsGateVerdict(
      "reddoorla/x",
      fakeDeps({
        files: [
          {
            path: ".github/workflows/sync.yml",
            sha: "2",
            text: "on: workflow_dispatch\njobs:\n  build: {}\n",
          },
        ],
        required: [{ context: "build", integrationId: GITHUB_ACTIONS_APP_ID }],
      }),
    );
    expect(v.gaps).toEqual([
      'required check "build" on main is pinned to GitHub Actions, but no workflow in .github/workflows that runs on a pull request posts it, so PRs into main wait on it forever (unless a dynamic workflow, such as CodeQL default setup, posts it: this does not read those)',
    ]);
  });

  it("one PR branch that breaks ci.yml does not read as every PR blocked", async () => {
    const v = await actionsGateVerdict(
      "reddoorla/espada",
      fakeDeps({
        runs: {
          "ci.yml:pull_request": [
            run("startup_failure", "2026-12-07T06:00:00Z", "claude/edits-ci"),
            run("success", "2026-12-07T05:30:00Z", "renovate/main-all-minor-patch"),
            run("startup_failure", "2026-12-07T05:00:00Z", "claude/edits-ci"),
          ],
          "main-gate.yml:pull_request_target": ALL_RUNS,
        },
      }),
    );
    expect(v.gaps).toEqual([]);
    expect(v.notes[0]).toBe(
      'required check "ci / ci" starts (ci.yml on pull_request: newest success 2026-12-07 on renovate/main-all-minor-patch, after claude/edits-ci began failing to start on 2026-12-07)',
    );
  });

  it("dates another PR branch's failures from when they began, not from its newest", async () => {
    const v = await actionsGateVerdict(
      "reddoorla/espada",
      fakeDeps({
        runs: {
          "ci.yml:pull_request": [
            run("startup_failure", "2026-12-07T06:00:00Z", "claude/edits-ci"),
            run("success", "2026-12-06T05:30:00Z", "renovate/main-all-minor-patch"),
            run("startup_failure", "2026-12-05T05:00:00Z", "claude/edits-ci"),
          ],
          "main-gate.yml:pull_request_target": ALL_RUNS,
        },
      }),
    );
    expect(v.notes[0]).toBe(
      'required check "ci / ci" starts (ci.yml on pull_request: newest success 2026-12-06 on renovate/main-all-minor-patch, after claude/edits-ci began failing to start on 2026-12-05)',
    );
  });

  it("one PR branch failing for days with no newer start elsewhere is an unverified gap, not a start", async () => {
    const v = await actionsGateVerdict(
      "reddoorla/espada",
      fakeDeps({
        runs: {
          "ci.yml:pull_request": [
            run("startup_failure", "2026-12-07T06:00:00Z", "claude/x"),
            run("startup_failure", "2026-12-05T06:00:00Z", "claude/x"),
            run("success", "2026-12-04T06:00:00Z", "renovate/y"),
          ],
          "main-gate.yml:pull_request_target": ALL_RUNS,
        },
      }),
    );
    expect(v.gaps).toEqual([
      expect.stringMatching(
        /^required check "ci \/ ci": every decisive pull_request run of \.github\/workflows\/ci\.yml on claude\/x since 2026-12-05 is startup_failure \(newest 2026-12-07, .*\), and no other PR branch has had a decisive run since, so whether every PR into main is blocked was not judged \(unverified, not clean\)\. Fix: open the run page; if the cause is that branch's own edit to ci\.yml, fix it there, otherwise fix ci\.yml on main or the org's Actions policy\.$/,
      ),
    ]);
  });

  it("reads a workflow once and names every context it posts in one line", async () => {
    const deps = fakeDeps({
      files: [
        {
          path: ".github/workflows/test.yml",
          sha: "1",
          text: "on: pull_request\njobs:\n  test:\n    strategy:\n      matrix:\n        node: [22, 24]\n",
        },
      ],
      required: [
        { context: "test (22)", integrationId: null },
        { context: "test (24)", integrationId: GITHUB_ACTIONS_APP_ID },
        { context: "test (24)", integrationId: GITHUB_ACTIONS_APP_ID }, // org + repo ruleset
      ],
      runs: {
        "test.yml:pull_request": [
          run("startup_failure", "2026-12-06T01:00:00Z", "a"),
          run("startup_failure", "2026-12-06T00:00:00Z", "b"),
        ],
      },
    });
    const v = await actionsGateVerdict("reddoorla/x", deps);
    expect(deps.runReads).toEqual(["test.yml:pull_request"]);
    expect(v.gaps).toHaveLength(1);
    expect(v.gaps[0]).toMatch(/^required check "test \(22\)", "test \(24\)" cannot start: /);
  });

  it("a disabled or unregistered producer is a gap, whatever its old runs say", async () => {
    const disabled = await actionsGateVerdict(
      "reddoorla/espada",
      fakeDeps({
        runs: TODAY_RUNS,
        states: { "main-gate.yml": { present: true, state: "disabled_manually" } },
      }),
    );
    expect(disabled.gaps).toEqual([
      'required check "main-gate" comes from .github/workflows/main-gate.yml, which is disabled_manually, so it never reports and PRs into main wait. Fix: `gh workflow enable main-gate.yml -R reddoorla/espada`.',
    ]);
    const unregistered = await actionsGateVerdict(
      "reddoorla/espada",
      fakeDeps({ runs: TODAY_RUNS, states: { "main-gate.yml": { present: false } } }),
    );
    expect(unregistered.gaps).toEqual([
      'required check "main-gate" comes from .github/workflows/main-gate.yml, which Actions has not registered (unverified, not clean)',
    ]);
  });

  it("flags a second workflow on pull_request_target, and only that one", async () => {
    const deps = fakeDeps({
      files: [
        ...ESPADA_FILES,
        {
          path: ".github/workflows/preview.yml",
          sha: "b0b0",
          text: "on:\n  pull_request_target:\n    types: [opened]\njobs:\n  preview: {}\n",
        },
      ],
      runs: TODAY_RUNS,
    });
    const v = await actionsGateVerdict("reddoorla/espada", deps);
    expect(v.gaps).toHaveLength(1);
    expect(v.gaps[0]).toMatch(
      /^\.github\/workflows\/preview\.yml runs on pull_request_target, which only main-gate\.yml may use/,
    );
  });

  it("flags a main-gate.yml whose blob differs from the template past its short prefix", async () => {
    const drifted = `${MAIN_GATE_TEMPLATE_BLOB.slice(0, 12)}${"0".repeat(28)}`;
    const deps = fakeDeps({
      files: [ESPADA_FILES[0]!, { ...ESPADA_FILES[1]!, sha: drifted }],
      runs: TODAY_RUNS,
    });
    const v = await actionsGateVerdict("reddoorla/espada", deps);
    expect(v.gaps).toHaveLength(1);
    expect(v.gaps[0]).toMatch(
      /^\.github\/workflows\/main-gate\.yml differs from the reviewed template \(blob 1ac83a8, template 1ac83a8\)/,
    );
  });

  it("a main-gate.yml still on the previous reviewed template is a note, not a gap", async () => {
    const old = { ...ESPADA_FILES[1]!, sha: MAIN_GATE_PREVIOUS_BLOB };
    const both = await actionsGateVerdict(
      "reddoorla/espada",
      fakeDeps({ files: [ESPADA_FILES[0]!, old], runs: TODAY_RUNS }),
    );
    expect(both.gaps).toEqual([]);
    const current = await actionsGateVerdict("reddoorla/espada", fakeDeps({ runs: TODAY_RUNS }));
    expect(both.notes).toEqual([
      ".github/workflows/main-gate.yml is the previous reviewed template (blob a0ac6eb): copy " +
        "docs/runbooks/staging-flow/main-gate.yml from reddoor-maintenance over it",
      ...current.notes,
    ]);
    expect(MAIN_GATE_PREVIOUS_BLOB).toHaveLength(40);
    expect(MAIN_GATE_PREVIOUS_BLOB).not.toBe(MAIN_GATE_TEMPLATE_BLOB);
  });

  it("a required check no PR workflow posts is a gap; one pinned to another app is not judged", async () => {
    const deps = fakeDeps({
      required: [
        { context: "e2e", integrationId: GITHUB_ACTIONS_APP_ID },
        { context: "e2e", integrationId: GITHUB_ACTIONS_APP_ID }, // org + repo ruleset
        { context: "ci / ci", integrationId: 12345 }, // another app's check of the same name
        { context: "netlify/deploy", integrationId: null },
      ],
      runs: {},
    });
    const v = await actionsGateVerdict("reddoorla/espada", deps);
    expect(v.gaps).toEqual([
      'required check "e2e" on main is pinned to GitHub Actions, but no workflow in .github/workflows that runs on a pull request posts it, so PRs into main wait on it forever (unless a dynamic workflow, such as CodeQL default setup, posts it: this does not read those)',
      'required check "netlify/deploy" on main: no workflow that runs on a pull request posts it, and the ruleset pins no app, so whether it can report was not judged (unverified, not clean). Fix: pin it to its app in the ruleset, or restore the job that posts it.',
    ]);
    expect(deps.runReads).toEqual([]);
  });

  it("an unpinned required check whose job was renamed is a gap, not silence", async () => {
    // Every site requires `ci / ci` with no app pinned.
    const renamed = CI_YML.replace("  ci:\n", "  build:\n");
    const v = await actionsGateVerdict(
      "reddoorla/espada",
      fakeDeps({
        files: [{ path: ".github/workflows/ci.yml", sha: "1", text: renamed }],
        required: [{ context: "ci / ci", integrationId: null }],
      }),
    );
    expect(v.gaps).toHaveLength(1);
    expect(v.gaps[0]).toMatch(
      /^required check "ci \/ ci" on main: no workflow .* \(unverified, not clean\)/,
    );
  });

  it("a window with no verdict names its newest conclusion and is unverified", async () => {
    const v = await actionsGateVerdict(
      "reddoorla/espada",
      fakeDeps({
        runs: {
          "ci.yml:pull_request": [OK_RUN],
          "main-gate.yml:pull_request_target": [run("cancelled", "2026-12-06T00:00:00Z", "b", "c")],
        },
      }),
    );
    expect(v.gaps).toEqual([
      'required check "main-gate": none of the last 1 completed pull_request_target runs of .github/workflows/main-gate.yml reached a verdict (newest cancelled, c) (unverified, not clean)',
    ]);
  });

  it("a refused read is one gap naming that read, and the other reads still run", async () => {
    const list = await actionsGateVerdict("reddoorla/espada", fakeDeps({ throwOn: "list" }));
    expect(list.gaps).toEqual([
      "workflow files unreadable — contents read refused (HTTP 403) (unverified, not clean)",
    ]);
    const required = await actionsGateVerdict(
      "reddoorla/espada",
      fakeDeps({ throwOn: "required" }),
    );
    expect(required.gaps).toEqual([
      "required checks on main unreadable — rules read refused (HTTP 403) (unverified, not clean)",
    ]);

    // One file's text and one workflow's runs refused: the other files are still
    // scanned for pull_request_target, and the other check is still judged.
    const partial = await actionsGateVerdict(
      "reddoorla/espada",
      fakeDeps({
        files: [
          { path: ".github/workflows/a.yml", sha: "1", text: new Error("blob read refused") },
          ...ESPADA_FILES,
          {
            path: ".github/workflows/z.yml",
            sha: "2",
            text: "on: pull_request_target\njobs:\n  z: {}\n",
          },
        ],
        runs: {
          "ci.yml:pull_request": new Error("runs read refused"),
          "main-gate.yml:pull_request_target": RUNS_1205,
        },
      }),
    );
    expect(partial.gaps).toHaveLength(4);
    expect(partial.gaps[0]).toBe(
      ".github/workflows/a.yml unreadable — blob read refused (unverified, not clean)",
    );
    expect(partial.gaps[1]).toMatch(/^\.github\/workflows\/z\.yml runs on pull_request_target/);
    expect(partial.gaps[2]).toBe(
      "pull_request runs of .github/workflows/ci.yml unreadable — runs read refused (unverified, not clean)",
    );
    expect(partial.gaps[3]).toMatch(/^required check "main-gate" cannot start: /);
  });

  it("an unparseable workflow is unverified, not skipped", async () => {
    const v = await actionsGateVerdict(
      "reddoorla/espada",
      fakeDeps({
        files: [{ path: ".github/workflows/broken.yml", sha: "dead", text: "on: [unclosed\n" }],
        required: [],
      }),
    );
    expect(v.gaps).toEqual([
      ".github/workflows/broken.yml could not be parsed, so its triggers and jobs were not read (unverified, not clean)",
    ]);
  });

  it("a file that could not be read leaves a check with no poster unverified, not definite", async () => {
    for (const text of [new Error("HTTP 502"), "on: [unclosed\n"]) {
      const v = await actionsGateVerdict(
        "reddoorla/espada",
        fakeDeps({ files: [ESPADA_FILES[0]!, { ...ESPADA_FILES[1]!, text }], runs: TODAY_RUNS }),
      );
      expect(v.gaps).toHaveLength(2);
      expect(v.gaps[1]).toBe(
        'required check "main-gate" on main: no workflow that was read posts it, but .github/workflows/main-gate.yml could not be read, so whether it can report was not judged (unverified, not clean)',
      );
    }
  });

  it("a check two workflows post is a gap only when neither can post it", async () => {
    const files = [
      ESPADA_FILES[0]!,
      { path: ".github/workflows/old-ci.yml", sha: "9", text: CI_YML },
    ];
    const retired = await actionsGateVerdict(
      "reddoorla/espada",
      fakeDeps({
        files,
        required: [{ context: "ci / ci", integrationId: null }],
        runs: { "ci.yml:pull_request": [OK_RUN] },
        states: { "old-ci.yml": { present: true, state: "disabled_manually" } },
      }),
    );
    expect(retired.gaps).toEqual([]);
    expect(retired.notes).toEqual([
      'required check "ci / ci" starts (ci.yml on pull_request: newest success 2026-12-07)',
      '(not needed while .github/workflows/ci.yml posts it) required check "ci / ci" comes from .github/workflows/old-ci.yml, which is disabled_manually, so it never reports and PRs into main wait. Fix: `gh workflow enable old-ci.yml -R reddoorla/espada`.',
    ]);
    const both = await actionsGateVerdict(
      "reddoorla/espada",
      fakeDeps({
        files,
        required: [{ context: "ci / ci", integrationId: null }],
        runs: { "ci.yml:pull_request": [OK_RUN] },
        states: {
          "ci.yml": { present: true, state: "disabled_manually" },
          "old-ci.yml": { present: true, state: "disabled_manually" },
        },
      }),
    );
    expect(both.gaps).toHaveLength(2);
  });

  it("a poster whose trigger skips PRs into main, or runs only on some paths, is a gap", async () => {
    const required = [{ context: "build", integrationId: GITHUB_ACTIONS_APP_ID }];
    const verdict = (on: string) =>
      actionsGateVerdict(
        "reddoorla/x",
        fakeDeps({
          files: [
            { path: ".github/workflows/ci.yml", sha: "1", text: `${on}jobs:\n  build: {}\n` },
          ],
          required,
          runs: { "ci.yml:pull_request": [OK_RUN] },
        }),
      );
    const ignored = await verdict("on:\n  pull_request:\n    branches-ignore: [main]\n");
    expect(ignored.gaps).toEqual([
      'required check "build" comes from .github/workflows/ci.yml, whose pull request triggers take no PR into main, so it never reports there and those PRs wait. Fix: let its `pull_request` trigger take PRs into main.',
    ]);
    expect((await verdict("on:\n  pull_request:\n    branches: [staging]\n")).gaps).toEqual(
      ignored.gaps,
    );
    const paths = await verdict("on:\n  pull_request:\n    paths: ['docs/**']\n");
    expect(paths.gaps).toEqual([
      'required check "build" comes from .github/workflows/ci.yml, which runs on pull_request only when listed files change (a paths filter), so a PR into main that changes none of them waits on it with no red. Fix: drop the paths filter; skip inside the job instead.',
    ]);
    const unknown = await verdict("on:\n  pull_request:\n    branches: ['mai[n]']\n");
    expect(unknown.gaps[0]).toMatch(
      /whose pull_request branch filter this cannot evaluate.*\(unverified, not clean\)$/,
    );
    const taken = await verdict("on:\n  pull_request:\n    branches: [main]\n");
    expect(taken.gaps).toEqual([]);
  });

  it("a workflow only on merge_group posts no PR check: a check only it posts is a gap", async () => {
    const v = await actionsGateVerdict(
      "reddoorla/x",
      fakeDeps({
        files: [
          {
            path: ".github/workflows/q.yml",
            sha: "1",
            text: "on: merge_group\njobs:\n  build: {}\n",
          },
        ],
        required: [{ context: "build", integrationId: GITHUB_ACTIONS_APP_ID }],
      }),
    );
    expect(v.gaps).toHaveLength(1);
    expect(v.gaps[0]).toMatch(
      /^required check "build" on main is pinned to GitHub Actions, but no workflow/,
    );
  });

  it("a state read that throws is unverified; a workflow with no runs yet is a note", async () => {
    const refused = await actionsGateVerdict(
      "reddoorla/espada",
      fakeDeps({ runs: TODAY_RUNS, states: { "main-gate.yml": new Error("HTTP 500") } }),
    );
    expect(refused.gaps).toEqual([
      "state of .github/workflows/main-gate.yml unreadable — HTTP 500 (unverified, not clean)",
    ]);
    const fresh = await actionsGateVerdict(
      "reddoorla/espada",
      fakeDeps({
        runs: { "ci.yml:pull_request": [OK_RUN], "main-gate.yml:pull_request_target": [] },
      }),
    );
    expect(fresh.gaps).toEqual([]);
    expect(fresh.notes[1]).toBe(
      'required check "main-gate" has no completed pull_request_target run of main-gate.yml yet',
    );
  });

  it("judges a workflow once even when it posts checks in two groups", async () => {
    const deps = fakeDeps({
      files: [
        {
          path: ".github/workflows/ci.yml",
          sha: "1",
          text: "on: pull_request\njobs:\n  a: {}\n  b: {}\n",
        },
        { path: ".github/workflows/old.yml", sha: "2", text: "on: pull_request\njobs:\n  b: {}\n" },
      ],
      required: [
        { context: "a", integrationId: GITHUB_ACTIONS_APP_ID },
        { context: "b", integrationId: GITHUB_ACTIONS_APP_ID },
      ],
      runs: { "ci.yml:pull_request": [OK_RUN], "old.yml:pull_request": [OK_RUN] },
    });
    const v = await actionsGateVerdict("reddoorla/x", deps);
    expect(v.gaps).toEqual([]);
    expect(deps.runReads).toEqual(["ci.yml:pull_request", "old.yml:pull_request"]);
  });

  it("a second poster that has never run does not clear one that cannot start", async () => {
    const v = await actionsGateVerdict(
      "reddoorla/espada",
      fakeDeps({
        files: [
          ESPADA_FILES[0]!,
          { path: ".github/workflows/ci-next.yml", sha: "3", text: CI_YML },
        ],
        required: [{ context: "ci / ci", integrationId: null }],
        runs: {
          "ci.yml:pull_request": [
            run("startup_failure", "2026-12-06T01:00:00Z", "a"),
            run("startup_failure", "2026-12-06T00:00:00Z", "b"),
          ],
          "ci-next.yml:pull_request": [],
        },
      }),
    );
    expect(v.gaps).toHaveLength(2);
    expect(v.gaps[0]).toMatch(/^required check "ci \/ ci" cannot start: /);
    expect(v.gaps[1]).toBe(
      'required check "ci / ci" has no completed pull_request run of ci-next.yml yet, so it does not clear the check beside another poster (unverified, not clean)',
    );
  });

  it("a job named with an expression leaves a check with no poster unverified", async () => {
    const v = await actionsGateVerdict(
      "reddoorla/x",
      fakeDeps({
        files: [
          {
            path: ".github/workflows/ci.yml",
            sha: "1",
            text: "on: pull_request\njobs:\n  t:\n    name: test-${{ matrix.node }}\n",
          },
        ],
        required: [{ context: "test-20", integrationId: GITHUB_ACTIONS_APP_ID }],
      }),
    );
    expect(v.gaps).toEqual([
      'required check "test-20" on main: no workflow that was read posts it, but .github/workflows/ci.yml names a job with an expression, so whether it can report was not judged (unverified, not clean)',
    ]);
    const nightly = await actionsGateVerdict(
      "reddoorla/x",
      fakeDeps({
        files: [
          {
            path: ".github/workflows/nightly.yml",
            sha: "1",
            text: "on: schedule\njobs:\n  t:\n    name: test-${{ matrix.node }}\n",
          },
        ],
        required: [{ context: "test-20", integrationId: GITHUB_ACTIONS_APP_ID }],
      }),
    );
    expect(nightly.gaps[0]).toMatch(
      /^required check "test-20" on main is pinned to GitHub Actions/,
    );
  });

  it("two posters with complementary path filters are unverified, not two gaps", async () => {
    const v = await actionsGateVerdict(
      "reddoorla/x",
      fakeDeps({
        files: [
          {
            path: ".github/workflows/ci.yml",
            sha: "1",
            text: "on:\n  pull_request:\n    paths: ['src/**']\njobs:\n  build: {}\n",
          },
          {
            path: ".github/workflows/ci-skip.yml",
            sha: "2",
            text: "on:\n  pull_request:\n    paths-ignore: ['src/**']\njobs:\n  build: {}\n",
          },
        ],
        required: [{ context: "build", integrationId: GITHUB_ACTIONS_APP_ID }],
        runs: { "ci.yml:pull_request": [OK_RUN], "ci-skip.yml:pull_request": [OK_RUN] },
      }),
    );
    expect(v.gaps).toEqual([
      'required check "build" is posted by .github/workflows/ci.yml and .github/workflows/ci-skip.yml, each only when its listed files change; whether together they cover every PR into main was not judged (unverified, not clean)',
    ]);
  });

  it("a path-filtered poster that also cannot start is not folded into the pair line", async () => {
    const v = await actionsGateVerdict(
      "reddoorla/x",
      fakeDeps({
        files: [
          {
            path: ".github/workflows/ci.yml",
            sha: "1",
            text: "on:\n  pull_request:\n    paths: ['src/**']\njobs:\n  build: {}\n",
          },
          {
            path: ".github/workflows/ci-skip.yml",
            sha: "2",
            text: "on:\n  pull_request:\n    paths-ignore: ['src/**']\njobs:\n  build: {}\n",
          },
        ],
        required: [{ context: "build", integrationId: GITHUB_ACTIONS_APP_ID }],
        runs: {
          "ci.yml:pull_request": [
            run("startup_failure", "2026-12-06T01:00:00Z", "a"),
            run("startup_failure", "2026-12-06T00:00:00Z", "b"),
          ],
          "ci-skip.yml:pull_request": [OK_RUN],
        },
      }),
    );
    expect(v.gaps).toHaveLength(3);
    expect(v.gaps.filter((g) => / cannot start: /.test(g))).toHaveLength(1);
    expect(v.gaps.some((g) => g.includes("whether together they cover"))).toBe(false);
  });

  it("reads a trigger's types: one that skips new commits is a gap, one only on close posts nothing", async () => {
    const verdict = (types: string) =>
      actionsGateVerdict(
        "reddoorla/x",
        fakeDeps({
          files: [
            {
              path: ".github/workflows/ci.yml",
              sha: "1",
              text: `on:\n  pull_request:\n    types: ${types}\njobs:\n  build: {}\n`,
            },
          ],
          required: [{ context: "build", integrationId: GITHUB_ACTIONS_APP_ID }],
          runs: { "ci.yml:pull_request": [OK_RUN] },
        }),
      );
    expect((await verdict("[opened]")).gaps).toEqual([
      'required check "build" comes from .github/workflows/ci.yml, which runs on pull_request only for opened, not on synchronize, so a PR that gets a new commit has no check on its head and waits with no red. Fix: add synchronize to its types.',
    ]);
    expect((await verdict("[synchronize, reopened]")).gaps[0]).toMatch(
      /only for synchronize, reopened, not on opened, so a newly opened PR, until its next commit, has no check on its head .* Fix: add opened to its types\.$/,
    );
    expect((await verdict("[reopened]")).gaps[0]).toMatch(
      /only for reopened, not on opened or synchronize, so a PR that is opened, or gets a new commit, has no check on its head .* Fix: add opened and synchronize to its types\.$/,
    );
    expect((await verdict("[closed]")).gaps[0]).toMatch(
      /^required check "build" on main is pinned to GitHub Actions, but no workflow/,
    );
    expect((await verdict("[opened, synchronize, labeled]")).gaps).toEqual([]);
  });

  describe("a push workflow is a poster: its run on a PR's head branch posts the check on the PR's head commit", () => {
    const required = [{ context: "ci", integrationId: GITHUB_ACTIONS_APP_ID }];
    const pushDeps = (
      on: string,
      opts: {
        runs?: Record<string, WorkflowRun[] | Error>;
        states?: Record<string, WorkflowState | Error>;
        jobs?: string;
      } = {},
    ) =>
      fakeDeps({
        files: [
          {
            path: ".github/workflows/ci.yml",
            sha: "1",
            text: `on:\n${on}\njobs:\n${opts.jobs ?? "  ci: {}"}\n`,
          },
        ],
        required,
        runs: opts.runs ?? { "ci.yml:push": [OK_RUN] },
        ...(opts.states ? { states: opts.states } : {}),
      });
    const verdict = (on: string, opts: Parameters<typeof pushDeps>[1] = {}) =>
      actionsGateVerdict("reddoorla/x", pushDeps(on, opts));
    const forever =
      /^required check "ci" on main is pinned to GitHub Actions, but no workflow .* wait on it forever/;

    const unverified = (
      start: string,
      fix = "post it from a pull_request trigger",
      file = ".github/workflows/ci.yml",
    ) =>
      `required check "ci" comes from ${file}, which posts it on a PR's head only through push runs on head branches (${start}), and push runs post it only on PRs from this repo's own branches, never a fork's, so whether every PR into main gets it was not judged (unverified, not clean). Fix: ${fix}.`;

    it("reaching every PR head, it is judged on its push runs, and a start reads unverified, never clean", async () => {
      for (const on of [
        "  push:",
        "  push:\n    branches: ['**']",
        "  push:\n    branches: ['**', '!main']",
        "  push:\n    branches-ignore: [main]",
      ]) {
        const deps = pushDeps(on);
        const v = await actionsGateVerdict("reddoorla/x", deps);
        expect(v.gaps, on).toEqual([unverified("newest start 2026-12-07 on renovate/x")]);
        expect(v.notes, on).toEqual([]);
        expect(deps.runReads, on).toEqual(["ci.yml:push"]);
      }
    });

    it("reaching no PR head (the default branch only, tags only, all ignored, none listed), it is not a poster", async () => {
      for (const on of [
        "  push:\n    branches: [main]",
        "  push:\n    tags: ['v*']",
        "  push:\n    tags-ignore: ['v1']",
        "  push:\n    branches: ['!main']",
        "  push:\n    branches: []",
        "  push:\n    branches-ignore: ['**']",
        "  push:\n    tags: ['v*']\n    branches-ignore: ['**']",
      ]) {
        const deps = pushDeps(on);
        const v = await actionsGateVerdict("reddoorla/x", deps);
        expect(v.gaps, on).toEqual([expect.stringMatching(forever)]);
        expect(deps.healthReads, on).toEqual([]);
      }
    });

    it("a branch list that reaches only some heads is a gap naming them", async () => {
      expect((await verdict("  push:\n    branches: [main, staging]")).gaps).toEqual([
        'required check "ci" comes from .github/workflows/ci.yml, which posts it on a PR\'s head only through push to staging, so a PR into main from any other branch has no check on its head and waits with no red. Fix, any one of: (1) post it from a pull_request trigger; (2) let its push take every branch.',
      ]);
      expect((await verdict("  push:\n    tags: ['v*']\n    branches: [staging]")).gaps[0]).toMatch(
        /only through push to staging, so/,
      );
      expect((await verdict("  push:\n    branches: ['feature/**']")).gaps[0]).toMatch(
        /only through push to branches matching feature\/\*\*, so/,
      );
      expect((await verdict("  push:\n    branches: ['**', '!release/**']")).gaps[0]).toMatch(
        /only through push to branches matching \*\*, !release\/\*\*, so/,
      );
      expect((await verdict("  push:\n    branches-ignore: [main, staging]")).gaps[0]).toMatch(
        /only through push to branches not matching staging, so/,
      );
      expect((await verdict("  push:\n    branches: ['fix-?']")).gaps).toEqual([
        'required check "ci" comes from .github/workflows/ci.yml, whose push branch filter this cannot evaluate, so whether its push runs reach PRs\' head branches was not judged (unverified, not clean). Fix: write its push branches with `*`, `**` and literal names, not `?`, `+` or `[...]`.',
      ]);
    });

    const heads = [
      run("startup_failure", "2026-12-07T05:01:00Z", "claude/b", "u-b"),
      run("startup_failure", "2026-12-07T05:00:00Z", "renovate/a", "u-a"),
    ];
    const headsCannotStart =
      /^required check "ci" cannot start: the newest decisive push run of \.github\/workflows\/ci\.yml on each of the two latest branches is startup_failure \(2026-12-07, u-b\)/;

    it("its base branch's own push runs, and tag runs, are no vote for PR heads", async () => {
      // A fix merged to main starts there while the PR branches still carry the broken copy.
      const onMain = run("success", "2026-12-07T06:00:00Z", "main");
      expect(
        (await verdict("  push:", { runs: { "ci.yml:push": [onMain, ...heads] } })).gaps,
      ).toEqual([expect.stringMatching(headsCannotStart)]);
      // A release tag runs the tag's copy; its run names the tag, or no branch, as its branch.
      // Its run is dropped when the tags take its name and the branches do not.
      const onTag = run("success", "2026-12-07T06:00:00Z", "v1.2.0");
      const some = /^required check "ci" comes from .*only through push to branches matching/;
      const feature = [
        run("startup_failure", "2026-12-07T05:01:00Z", "feature/b", "u-b"),
        run("startup_failure", "2026-12-07T05:00:00Z", "feature/a", "u-a"),
      ];
      const featureTagged = "  push:\n    branches: ['feature/**']\n    tags: ['v*']";
      expect(
        (await verdict(featureTagged, { runs: { "ci.yml:push": [onTag, ...feature] } })).gaps,
      ).toEqual([expect.stringMatching(some), expect.stringMatching(headsCannotStart)]);
      // When a tag match cannot be evaluated the run is kept, here as a branch that starts.
      const semverFeature =
        "  push:\n    branches: ['feature/**']\n    tags: ['v[0-9]+.[0-9]+.[0-9]+']";
      expect(
        (await verdict(semverFeature, { runs: { "ci.yml:push": [onTag, ...feature] } })).gaps,
      ).toEqual([expect.stringMatching(some)]);
      // Where the branches take the name too, a tag cannot be told from a branch by its
      // name, and its run counts as a branch's (the documented limit, as under a bare push).
      const tagged = "  push:\n    branches: ['**']\n    tags: ['v*']";
      expect((await verdict(tagged, { runs: { "ci.yml:push": [onTag, ...heads] } })).gaps).toEqual([
        unverified("newest start 2026-12-07 on v1.2.0"),
      ]);
      const noBranch = { ...onTag, headBranch: null };
      expect(
        (await verdict("  push:", { runs: { "ci.yml:push": [noBranch, ...heads] } })).gaps,
      ).toEqual([expect.stringMatching(headsCannotStart)]);
    });

    it("with no push run on a head branch yet, a push-only poster is unverified, not a new workflow", async () => {
      const v = await verdict("  push:", { runs: { "ci.yml:push": [] } });
      expect(v.gaps).toEqual([unverified("no push run on a head branch yet")]);
      expect(v.notes).toEqual([]);
    });

    it("an old head-branch start under newer failures on the base reads unverified (round 9 finding 1)", async () => {
      const onMain = Array.from({ length: 29 }, (_, i) =>
        run("startup_failure", `2026-12-07T05:${String(i).padStart(2, "0")}:00Z`, "main"),
      );
      const old = run("success", "2026-11-01T05:00:00Z", "feature/x");
      expect(
        (await verdict("  push:", { runs: { "ci.yml:push": [...onMain, old] } })).gaps,
      ).toEqual([unverified("newest start 2026-11-01 on feature/x")]);
      // A start on one branch after another began failing to start says so.
      const past = [
        run("startup_failure", "2026-12-07T06:00:00Z", "b2"),
        run("success", "2026-12-06T05:30:00Z", "a"),
        run("startup_failure", "2026-12-05T05:00:00Z", "b2"),
      ];
      expect((await verdict("  push:", { runs: { "ci.yml:push": past } })).gaps).toEqual([
        unverified("newest start 2026-12-06 on a, after b2 began failing to start on 2026-12-05"),
      ]);
    });

    it("tags that take branch names too (or cannot be evaluated) drop no branch run", async () => {
      for (const [tags, a, b] of [
        ["v[0-9]+.[0-9]+.[0-9]+", "renovate/a", "claude/b"],
        ["*", "staging", "develop"],
        ["**", "renovate/a", "claude/b"],
        ["v*", "renovate/a", "claude/b"],
      ] as const) {
        const on = `  push:\n    branches: ['**']\n    tags: ['${tags}']`;
        const runs = [
          run("startup_failure", "2026-12-07T05:01:00Z", b, "u-b"),
          run("startup_failure", "2026-12-07T05:00:00Z", a, "u-a"),
        ];
        expect((await verdict(on, { runs: { "ci.yml:push": runs } })).gaps, tags).toEqual([
          expect.stringMatching(headsCannotStart),
        ]);
      }
    });

    it("a page of push runs all on the base or a tag is unverified, not a new workflow", async () => {
      const onMain = (i: number) =>
        run("startup_failure", `2026-12-07T05:${String(i).padStart(2, "0")}:00Z`, "main");
      const thirty = Array.from({ length: 30 }, (_, i) => onMain(i));
      expect((await verdict("  push:", { runs: { "ci.yml:push": thirty } })).gaps).toEqual([
        "required check \"ci\": the 30 newest completed push runs of .github/workflows/ci.yml are all on main or have no branch (a tag's run), so none is counted as a head branch, and whether it starts on PRs' head branches was not judged (unverified, not clean)",
      ]);
      // A page of 2 to 29 is plural too, not only a full page of 30.
      expect(
        (await verdict("  push:", { runs: { "ci.yml:push": thirty.slice(0, 5) } })).gaps,
      ).toEqual([
        "required check \"ci\": the 5 newest completed push runs of .github/workflows/ci.yml are all on main or have no branch (a tag's run), so none is counted as a head branch, and whether it starts on PRs' head branches was not judged (unverified, not clean)",
      ]);
      const one = [run("success", "2026-12-07T06:00:00Z", "main")];
      expect((await verdict("  push:", { runs: { "ci.yml:push": one } })).gaps).toEqual([
        "required check \"ci\": the newest completed push run of .github/workflows/ci.yml is on main or has no branch (a tag's run), so it is not counted as a head branch, and whether it starts on PRs' head branches was not judged (unverified, not clean)",
      ]);
      // Tag patterns are named only when the trigger has them.
      const tagged = "  push:\n    branches: ['**']\n    tags: ['v*']";
      expect((await verdict(tagged, { runs: { "ci.yml:push": one } })).gaps).toEqual([
        'required check "ci": the newest completed push run of .github/workflows/ci.yml is on main, a tag, or a branch named like one of its push tag patterns, so it is not counted as a head branch, and whether it starts on PRs\' head branches was not judged (unverified, not clean)',
      ]);
      expect((await verdict(tagged, { runs: { "ci.yml:push": thirty } })).gaps).toEqual([
        'required check "ci": the 30 newest completed push runs of .github/workflows/ci.yml are all on main, a tag, or a branch named like one of its push tag patterns, so none is counted as a head branch, and whether it starts on PRs\' head branches was not judged (unverified, not clean)',
      ]);
      // An empty tags list has no patterns, so it reads like no tags.
      const noTags = "  push:\n    branches: ['**']\n    tags: []";
      expect((await verdict(noTags, { runs: { "ci.yml:push": one } })).gaps).toEqual([
        "required check \"ci\": the newest completed push run of .github/workflows/ci.yml is on main or has no branch (a tag's run), so it is not counted as a head branch, and whether it starts on PRs' head branches was not judged (unverified, not clean)",
      ]);
    });

    it("push runs never rescue a PR route: they are not read while a PR trigger takes main", async () => {
      const prCannotStart =
        /^required check "ci" cannot start: the newest decisive pull_request run of \.github\/workflows\/ci\.yml on each of the two latest PR branches is startup_failure \(2026-12-07, u-b2\)/;
      const prBroken = [
        run("startup_failure", "2026-12-07T05:01:00Z", "b2", "u-b2"),
        run("startup_failure", "2026-12-07T05:00:00Z", "a", "u-a"),
      ];
      for (const push of [
        [run("success", "2026-12-07T06:00:00Z", "a")], // a head's start after the break
        [run("success", "2026-12-07T06:00:00Z", "main")], // the base's
        [], // none yet
        heads, // push cannot start either
      ]) {
        const deps = pushDeps("  pull_request:\n  push:", {
          runs: { "ci.yml:pull_request": prBroken, "ci.yml:push": push },
        });
        const v = await actionsGateVerdict("reddoorla/x", deps);
        expect(v.gaps, JSON.stringify(push)).toEqual([expect.stringMatching(prCannotStart)]);
        expect(v.notes).toEqual([]);
        expect(deps.runReads).toEqual(["ci.yml:pull_request"]);
      }
      const fine = pushDeps("  pull_request:\n  push:", {
        runs: { "ci.yml:pull_request": [OK_RUN], "ci.yml:push": heads },
      });
      expect((await actionsGateVerdict("reddoorla/x", fine)).gaps).toEqual([]);
      expect(fine.runReads).toEqual(["ci.yml:pull_request"]);
    });

    it("a push-only workflow that reaches every head stays a poster beside a PR poster, but never clears", async () => {
      const files = (ci: string) => [
        { path: ".github/workflows/ci.yml", sha: "1", text: `on:\n${ci}\njobs:\n  ci: {}\n` },
        { path: ".github/workflows/push.yml", sha: "2", text: "on: push\njobs:\n  ci: {}\n" },
      ];
      const pushLine = unverified(
        "newest start 2026-12-07 on renovate/x",
        "post it from a pull_request trigger",
        ".github/workflows/push.yml",
      );
      // A never-run ci.yml beside a push workflow that cannot start is not a sole new poster.
      const fresh = await actionsGateVerdict(
        "reddoorla/x",
        fakeDeps({
          files: files("  pull_request:"),
          required,
          runs: { "ci.yml:pull_request": [], "push.yml:push": heads },
        }),
      );
      expect(fresh.gaps).toEqual([
        'required check "ci" has no completed pull_request run of ci.yml yet, so it does not clear the check beside another poster (unverified, not clean)',
        expect.stringMatching(
          /^required check "ci" cannot start: the newest decisive push run of \.github\/workflows\/push\.yml on each of the two latest branches/,
        ),
      ]);
      // A ci.yml that starts clears it; the push workflow's line is a note.
      const passing = await actionsGateVerdict(
        "reddoorla/x",
        fakeDeps({
          files: files("  pull_request:"),
          required,
          runs: { "ci.yml:pull_request": [OK_RUN], "push.yml:push": [OK_RUN] },
        }),
      );
      expect(passing.gaps).toEqual([]);
      expect(passing.notes).toEqual([
        'required check "ci" starts (ci.yml on pull_request: newest success 2026-12-07)',
        `(not needed while .github/workflows/ci.yml posts it) ${pushLine}`,
      ]);
      // A ci.yml that takes no PR into main does not hide the push workflow's line,
      // and, reaching main by no route, is no poster beside it (round 12 finding 1).
      const staging = await actionsGateVerdict(
        "reddoorla/x",
        fakeDeps({
          files: files("  pull_request:\n    branches: [staging]"),
          required,
          runs: { "push.yml:push": [OK_RUN] },
        }),
      );
      expect(staging.gaps).toEqual([pushLine]);
    });

    it("two push-only posters with complementary path filters fold into one unverified line", async () => {
      const v = await actionsGateVerdict(
        "reddoorla/x",
        fakeDeps({
          files: [
            {
              path: ".github/workflows/a.yml",
              sha: "1",
              text: "on:\n  push:\n    paths: ['src/**']\njobs:\n  ci: {}\n",
            },
            {
              path: ".github/workflows/b.yml",
              sha: "2",
              text: "on:\n  push:\n    paths-ignore: ['src/**']\njobs:\n  ci: {}\n",
            },
          ],
          required,
          runs: { "a.yml:push": [OK_RUN], "b.yml:push": [OK_RUN] },
        }),
      );
      expect(v.gaps).toEqual([
        'required check "ci" is posted by .github/workflows/a.yml and .github/workflows/b.yml, each only when its listed files change; whether together they cover every PR into main was not judged (unverified, not clean)',
      ]);
    });

    it("a push that reaches only some heads is not a poster beside a pull_request poster", async () => {
      const deps = fakeDeps({
        files: [
          {
            path: ".github/workflows/ci.yml",
            sha: "1",
            text: "on:\n  pull_request:\n  push:\n    branches: [main]\njobs:\n  ci: {}\n",
          },
          {
            path: ".github/workflows/deploy.yml",
            sha: "2",
            text: "on:\n  push:\n    branches: [main, staging]\njobs:\n  ci: {}\n",
          },
        ],
        required,
        runs: { "ci.yml:pull_request": [] },
      });
      const v = await actionsGateVerdict("reddoorla/x", deps);
      expect(v.gaps).toEqual([]);
      expect(v.notes).toEqual([
        'required check "ci" has no completed pull_request run of ci.yml yet',
      ]);
      expect(deps.healthReads).toEqual(["ci.yml"]);
    });

    it("nor is a push whose reach cannot be evaluated, beside a pull_request poster", async () => {
      const deps = fakeDeps({
        files: [
          {
            path: ".github/workflows/ci.yml",
            sha: "1",
            text: "on:\n  pull_request:\n  push:\n    branches: [main]\njobs:\n  ci: {}\n",
          },
          {
            path: ".github/workflows/deploy.yml",
            sha: "2",
            text: "on:\n  push:\n    branches: ['release-?']\njobs:\n  ci: {}\n",
          },
        ],
        required,
        runs: { "ci.yml:pull_request": [] },
      });
      const v = await actionsGateVerdict("reddoorla/x", deps);
      expect(v.gaps).toEqual([]);
      expect(v.notes).toEqual([
        'required check "ci" has no completed pull_request run of ci.yml yet',
      ]);
      expect(deps.healthReads).toEqual(["ci.yml"]);
    });

    it("a PR trigger that takes no PR into main hides no push poster, whatever its reach (round 11 finding 1)", async () => {
      for (const [branches, line] of [
        [
          "[main, staging]",
          `required check "ci" comes from .github/workflows/deploy.yml, which posts it on a PR's head only through push to staging, so a PR into main from any other branch has no check on its head and waits with no red. Fix, any one of: (1) post it from a pull_request trigger; (2) let its push take every branch; (3) let \`ci.yml\`'s \`pull_request\` trigger take PRs into main.`,
        ],
        [
          "['release-?']",
          'required check "ci" comes from .github/workflows/deploy.yml, whose push branch filter this cannot evaluate, so whether its push runs reach PRs\' head branches was not judged (unverified, not clean). Fix: write its push branches with `*`, `**` and literal names, not `?`, `+` or `[...]`.',
        ],
      ] as const) {
        const v = await actionsGateVerdict(
          "reddoorla/x",
          fakeDeps({
            files: [
              {
                path: ".github/workflows/ci.yml",
                sha: "1",
                text: "on:\n  pull_request:\n    branches: [staging]\njobs:\n  ci: {}\n",
              },
              {
                path: ".github/workflows/deploy.yml",
                sha: "2",
                text: `on:\n  push:\n    branches: ${branches}\njobs:\n  ci: {}\n`,
              },
            ],
            required,
            runs: { "deploy.yml:push": [] },
          }),
        );
        // ci.yml reaches main by no route, so beside deploy.yml it is no poster (round 12 finding 1).
        expect(v.gaps, branches).toEqual([line]);
      }
    });

    it("a file whose PR trigger takes no PR into main is no poster beside one that does, unless its push reaches every head", async () => {
      const deps = fakeDeps({
        files: [
          {
            path: ".github/workflows/ci.yml",
            sha: "1",
            text: "on: pull_request\njobs:\n  ci: {}\n",
          },
          {
            path: ".github/workflows/a.yml",
            sha: "2",
            text: "on:\n  pull_request:\n    branches: [staging]\n  push:\n    branches: [main, staging]\njobs:\n  ci: {}\n",
          },
        ],
        required,
        runs: { "ci.yml:pull_request": [] },
      });
      const v = await actionsGateVerdict("reddoorla/x", deps);
      expect(v.gaps).toEqual([]);
      expect(v.notes).toEqual([
        'required check "ci" has no completed pull_request run of ci.yml yet',
      ]);
      expect(deps.healthReads).toEqual(["ci.yml"]);
      // The same when a.yml's PR trigger takes main but posts nothing on an open PR (C1).
      const closed = fakeDeps({
        files: [
          {
            path: ".github/workflows/ci.yml",
            sha: "1",
            text: "on: pull_request\njobs:\n  ci: {}\n",
          },
          {
            path: ".github/workflows/a.yml",
            sha: "2",
            text: "on:\n  pull_request:\n    types: [closed]\n  push:\n    branches: [main, staging]\njobs:\n  ci: {}\n",
          },
        ],
        required,
        runs: { "ci.yml:pull_request": [] },
      });
      const c = await actionsGateVerdict("reddoorla/x", closed);
      expect(c.gaps).toEqual([]);
      expect(c.notes).toEqual(v.notes);
      expect(closed.healthReads).toEqual(["ci.yml"]);
    });

    it("a file that reaches main by no route is no poster beside one that reaches it by push (round 12 finding 1)", async () => {
      const deploy = {
        path: ".github/workflows/deploy.yml",
        sha: "2",
        text: "on: push\njobs:\n  ci: {}\n",
      };
      const aStaging = {
        path: ".github/workflows/a.yml",
        sha: "1",
        text: "on:\n  pull_request:\n    branches: [staging]\njobs:\n  ci: {}\n",
      };
      const gate = {
        path: ".github/workflows/main-gate.yml",
        sha: MAIN_GATE_TEMPLATE_BLOB,
        text: "on:\n  pull_request_target:\n    branches: [staging]\njobs:\n  ci: {}\n",
      };
      const deployLine = unverified(
        "newest start 2026-12-06 on feature/a",
        "post it from a pull_request trigger",
        ".github/workflows/deploy.yml",
      );
      for (const other of [aStaging, gate]) {
        const deps = fakeDeps({
          files: [other, deploy],
          required,
          runs: { "deploy.yml:push": [run("success", "2026-12-06T05:00:00Z", "feature/a")] },
        });
        const v = await actionsGateVerdict("reddoorla/x", deps);
        expect(v.gaps, other.path).toEqual([deployLine]);
        expect(v.notes, other.path).toEqual([]);
        expect(deps.healthReads, other.path).toEqual(["deploy.yml"]);
      }
      // A push whose reach cannot be evaluated still reaches main as far as this can tell.
      const unknown = await actionsGateVerdict(
        "reddoorla/x",
        fakeDeps({
          files: [
            aStaging,
            { ...deploy, text: "on:\n  push:\n    branches: ['rel-?']\njobs:\n  ci: {}\n" },
          ],
          required,
          runs: {},
        }),
      );
      expect(unknown.gaps).toEqual([
        'required check "ci" comes from .github/workflows/deploy.yml, whose push branch filter this cannot evaluate, so whether its push runs reach PRs\' head branches was not judged (unverified, not clean). Fix: write its push branches with `*`, `**` and literal names, not `?`, `+` or `[...]`.',
      ]);
      // Alone, a.yml is still the poster, and reads red.
      const alone = await actionsGateVerdict(
        "reddoorla/x",
        fakeDeps({ files: [aStaging], required, runs: {} }),
      );
      expect(alone.gaps).toEqual([
        'required check "ci" comes from .github/workflows/a.yml, whose pull request triggers take no PR into main, so it never reports there and those PRs wait. Fix: let its `pull_request` trigger take PRs into main.',
      ]);
      // Two such files with no other poster are each still a poster, and each reads red.
      const bDev = {
        path: ".github/workflows/b.yml",
        sha: "3",
        text: "on:\n  pull_request:\n    branches: [dev]\njobs:\n  ci: {}\n",
      };
      const two = await actionsGateVerdict(
        "reddoorla/x",
        fakeDeps({ files: [aStaging, bDev], required, runs: {} }),
      );
      expect(two.gaps).toEqual([
        'required check "ci" comes from .github/workflows/a.yml, whose pull request triggers take no PR into main, so it never reports there and those PRs wait. Fix: let its `pull_request` trigger take PRs into main.',
        'required check "ci" comes from .github/workflows/b.yml, whose pull request triggers take no PR into main, so it never reports there and those PRs wait. Fix: let its `pull_request` trigger take PRs into main.',
      ]);
      // A PR trigger that takes main but posts nothing on an open PR reaches it by no
      // route either (round 13 finding 2): beside a some-reach push, a.yml is dropped.
      const closed = {
        path: ".github/workflows/a.yml",
        sha: "1",
        text: "on:\n  pull_request:\n    types: [closed]\n  pull_request_target:\n    branches: [staging]\njobs:\n  ci: {}\n",
      };
      const prtLine = expect.stringMatching(
        /^\.github\/workflows\/a\.yml runs on pull_request_target, which only main-gate\.yml may use/,
      );
      const someDeploy = await actionsGateVerdict(
        "reddoorla/x",
        fakeDeps({
          files: [
            closed,
            { ...deploy, text: "on:\n  push:\n    branches: [main, staging]\njobs:\n  ci: {}\n" },
          ],
          required,
          runs: { "deploy.yml:push": [] },
        }),
      );
      expect(someDeploy.gaps).toEqual([
        prtLine,
        "required check \"ci\" comes from .github/workflows/deploy.yml, which posts it on a PR's head only through push to staging, so a PR into main from any other branch has no check on its head and waits with no red. Fix, any one of: (1) post it from a pull_request trigger; (2) let its push take every branch; (3) add opened and synchronize to `a.yml`'s `pull_request` types.",
      ]);
      // And beside a push that reaches every head.
      const everyDeploy = await actionsGateVerdict(
        "reddoorla/x",
        fakeDeps({
          files: [closed, deploy],
          required,
          runs: { "deploy.yml:push": [run("success", "2026-12-06T05:00:00Z", "feature/a")] },
        }),
      );
      expect(everyDeploy.gaps).toEqual([prtLine, deployLine]);
    });

    it("a PR trigger that posts nothing on an open PR does not hide a some-reach push poster (B1)", async () => {
      const deploy = (branches: string) => ({
        path: ".github/workflows/deploy.yml",
        sha: "2",
        text: `on:\n  push:\n    branches: ${branches}\njobs:\n  ci: {}\n`,
      });
      const ci = (push: string) => ({
        path: ".github/workflows/ci.yml",
        sha: "1",
        text: `on:\n  pull_request:\n    types: [closed]\n${push}\njobs:\n  ci: {}\n`,
      });
      const v = await actionsGateVerdict(
        "reddoorla/x",
        fakeDeps({
          files: [ci("  push:\n    branches: [main, staging]"), deploy("[dev]")],
          required,
          runs: { "ci.yml:push": [], "deploy.yml:push": [] },
        }),
      );
      expect(v.gaps).toEqual([
        'required check "ci" comes from .github/workflows/ci.yml, which posts it on a PR\'s head only through push to staging, so a PR into main from any other branch has no check on its head and waits with no red. Fix, any one of: (1) add opened and synchronize to its `pull_request` types; (2) let its push take every branch.',
        'required check "ci" comes from .github/workflows/deploy.yml, which posts it on a PR\'s head only through push to dev, so a PR into main from any other branch has no check on its head and waits with no red. Fix, any one of: (1) post it from a pull_request trigger; (2) let its push take every branch.',
      ]);
      // When ci.yml's push reaches every head, it hides deploy.yml's some-reach line as a PR
      // poster would (round 13 finding 1): every same-repo PR gets the check on its head.
      const every = await actionsGateVerdict(
        "reddoorla/x",
        fakeDeps({
          files: [ci("  push:"), deploy("[main, staging]")],
          required,
          runs: { "ci.yml:push": [OK_RUN], "deploy.yml:push": [] },
        }),
      );
      expect(every.gaps).toEqual([
        unverified(
          "newest start 2026-12-07 on renovate/x",
          "add opened and synchronize to its `pull_request` types",
        ),
      ]);
    });

    it("a push that reaches every head hides a some-reach push poster, as a PR poster does (round 13 finding 1)", async () => {
      const ci = {
        path: ".github/workflows/ci.yml",
        sha: "1",
        text: "on: push\njobs:\n  ci: {}\n",
      };
      const deploy = (branches: string) => ({
        path: ".github/workflows/deploy.yml",
        sha: "2",
        text: `on:\n  push:\n    branches: ${branches}\njobs:\n  ci: {}\n`,
      });
      const v = await actionsGateVerdict(
        "reddoorla/x",
        fakeDeps({
          files: [ci, deploy("[main, staging]")],
          required,
          runs: {
            "ci.yml:push": [run("success", "2026-12-06T05:00:00Z", "feature/a")],
            "deploy.yml:push": [run("success", "2026-12-06T05:00:00Z", "staging")],
          },
        }),
      );
      expect(v.gaps).toEqual([unverified("newest start 2026-12-06 on feature/a")]);
      expect(v.notes).toEqual([]);
      // Control: beside a push that reaches only some heads too, deploy's line still shows.
      const some = await actionsGateVerdict(
        "reddoorla/x",
        fakeDeps({
          files: [
            { ...ci, text: "on:\n  push:\n    branches: [main, dev]\njobs:\n  ci: {}\n" },
            deploy("[main, staging]"),
          ],
          required,
          runs: { "ci.yml:push": [], "deploy.yml:push": [] },
        }),
      );
      expect(some.gaps).toEqual([
        'required check "ci" comes from .github/workflows/ci.yml, which posts it on a PR\'s head only through push to dev, so a PR into main from any other branch has no check on its head and waits with no red. Fix, any one of: (1) post it from a pull_request trigger; (2) let its push take every branch.',
        'required check "ci" comes from .github/workflows/deploy.yml, which posts it on a PR\'s head only through push to staging, so a PR into main from any other branch has no check on its head and waits with no red. Fix, any one of: (1) post it from a pull_request trigger; (2) let its push take every branch.',
      ]);
    });

    it("a push that reaches every head hides a some-reach push poster from a file that also has a PR trigger (round 14 finding 1)", async () => {
      const deploy = {
        path: ".github/workflows/deploy.yml",
        sha: "2",
        text: "on:\n  push:\n    branches: [main, staging]\njobs:\n  ci: {}\n",
      };
      for (const [pr, fix] of [
        ["    branches: [staging]", "let its `pull_request` trigger take PRs into main"],
        ["    types: [closed]", "add opened and synchronize to its `pull_request` types"],
      ] as const) {
        const deps = fakeDeps({
          files: [
            {
              path: ".github/workflows/ci.yml",
              sha: "1",
              text: `on:\n  pull_request:\n${pr}\n  push:\njobs:\n  ci: {}\n`,
            },
            deploy,
          ],
          required,
          runs: {
            "ci.yml:push": [run("success", "2026-12-06T05:00:00Z", "feature/a")],
            "deploy.yml:push": [run("success", "2026-12-06T05:00:00Z", "staging")],
          },
        });
        const v = await actionsGateVerdict("reddoorla/x", deps);
        expect(v.gaps, pr).toEqual([unverified("newest start 2026-12-06 on feature/a", fix)]);
        expect(v.notes, pr).toEqual([]);
        expect(deps.healthReads, pr).toEqual(["ci.yml"]);
      }
    });

    it("whether a push reaches every head is read over the check's posters, not every workflow (round 14 finding 2)", async () => {
      const deps = fakeDeps({
        files: [
          {
            path: ".github/workflows/lint.yml",
            sha: "1",
            text: "on: push\njobs:\n  lint: {}\n",
          },
          {
            path: ".github/workflows/deploy.yml",
            sha: "2",
            text: "on:\n  push:\n    branches: [main, staging]\njobs:\n  ci: {}\n",
          },
        ],
        required,
        runs: { "deploy.yml:push": [run("success", "2026-12-06T05:00:00Z", "staging")] },
      });
      const v = await actionsGateVerdict("reddoorla/x", deps);
      expect(v.gaps).toEqual([
        'required check "ci" comes from .github/workflows/deploy.yml, which posts it on a PR\'s head only through push to staging, so a PR into main from any other branch has no check on its head and waits with no red. Fix, any one of: (1) post it from a pull_request trigger; (2) let its push take every branch.',
      ]);
      expect(deps.healthReads).toEqual(["deploy.yml"]);
    });

    it("reads the repo's own default branch, not main (round 14 finding 3)", async () => {
      const deploy = {
        path: ".github/workflows/deploy.yml",
        sha: "2",
        text: "on:\n  push:\n    branches: [master, staging]\njobs:\n  ci: {}\n",
      };
      const ci = (on: string) => ({
        path: ".github/workflows/ci.yml",
        sha: "1",
        text: `on:\n${on}\njobs:\n  ci: {}\n`,
      });
      // A PR poster on master hides deploy.yml's some-reach push, and its own red shows alone.
      const deps = fakeDeps({
        defaultBranch: "master",
        files: [ci("  pull_request:\n    branches: [master]"), deploy],
        required,
        runs: {
          "ci.yml:pull_request": [
            run("startup_failure", "2026-12-07T05:00:00Z", "a", "u-a"),
            run("startup_failure", "2026-12-07T04:00:00Z", "b", "u-b"),
          ],
          "deploy.yml:push": [],
        },
      });
      const v = await actionsGateVerdict("reddoorla/x", deps);
      expect(v.gaps).toEqual([
        'required check "ci" cannot start: the newest decisive pull_request run of .github/workflows/ci.yml on each of the two latest PR branches is startup_failure (2026-12-07, u-a). It posts no check run, so PRs into master wait with no red; the run page names the cause.',
      ]);
      expect(deps.healthReads).toEqual(["ci.yml"]);
      // The push line's branch reason names master.
      const staging = await actionsGateVerdict(
        "reddoorla/x",
        fakeDeps({
          defaultBranch: "master",
          files: [ci("  pull_request:\n    branches: [staging]\n  push:")],
          required,
          runs: { "ci.yml:push": [run("success", "2026-12-06T05:00:00Z", "feature/a")] },
        }),
      );
      expect(staging.gaps).toEqual([
        "required check \"ci\" comes from .github/workflows/ci.yml, which posts it on a PR's head only through push runs on head branches (newest start 2026-12-06 on feature/a), and push runs post it only on PRs from this repo's own branches, never a fork's, so whether every PR into master gets it was not judged (unverified, not clean). Fix: let its `pull_request` trigger take PRs into master.",
      ]);
      // A push run on master is the base's own, and the emptied-page line names master.
      const base = await actionsGateVerdict(
        "reddoorla/x",
        fakeDeps({
          defaultBranch: "master",
          files: [ci("  push:")],
          required,
          runs: { "ci.yml:push": [run("success", "2026-12-06T05:00:00Z", "master")] },
        }),
      );
      expect(base.gaps).toEqual([
        "required check \"ci\": the newest completed push run of .github/workflows/ci.yml is on master or has no branch (a tag's run), so it is not counted as a head branch, and whether it starts on PRs' head branches was not judged (unverified, not clean)",
      ]);
    });

    it("a PR branch filter this cannot evaluate, or pull_request_target, counts as taking main (A3, A5)", async () => {
      const deploy = {
        path: ".github/workflows/deploy.yml",
        sha: "2",
        text: "on:\n  push:\n    branches: [main, staging]\njobs:\n  ci: {}\n",
      };
      const ci = (on: string) => ({
        path: ".github/workflows/ci.yml",
        sha: "1",
        text: `on:\n${on}\njobs:\n  ci: {}\n`,
      });
      const unknown = fakeDeps({
        files: [ci("  pull_request:\n    branches: ['rel?']"), deploy],
        required,
        runs: {},
      });
      expect((await actionsGateVerdict("reddoorla/x", unknown)).gaps).toEqual([
        'required check "ci" comes from .github/workflows/ci.yml, whose pull_request branch filter this cannot evaluate, so whether it runs on PRs into main was not judged (unverified, not clean)',
      ]);
      expect(unknown.healthReads).toEqual(["ci.yml"]);
      const target = fakeDeps({
        files: [ci("  pull_request_target:"), deploy],
        required,
        runs: { "ci.yml:pull_request_target": [] },
      });
      const t = await actionsGateVerdict("reddoorla/x", target);
      expect(t.gaps).toEqual([
        expect.stringMatching(
          /^\.github\/workflows\/ci\.yml runs on pull_request_target, which only main-gate\.yml may use/,
        ),
      ]);
      expect(t.notes).toEqual([
        'required check "ci" has no completed pull_request_target run of ci.yml yet',
      ]);
      expect(target.healthReads).toEqual(["ci.yml"]);
    });

    it("the push line's Fix names why the PR triggers took no PR into main", async () => {
      // pull_request_target outside main-gate.yml is forbidden, so the Fix does not tell it to
      // take PRs into main: its own line says to move it to pull_request.
      const target = await verdict("  pull_request_target:\n    branches: [staging]\n  push:");
      expect(target.gaps).toEqual([
        expect.stringMatching(
          /^\.github\/workflows\/ci\.yml runs on pull_request_target, which only main-gate\.yml may use/,
        ),
        unverified("newest start 2026-12-07 on renovate/x"),
      ]);
      // In main-gate.yml, pull_request_target is read, and its types reason names it.
      const gate = await actionsGateVerdict(
        "reddoorla/x",
        fakeDeps({
          files: [
            {
              path: ".github/workflows/main-gate.yml",
              sha: MAIN_GATE_TEMPLATE_BLOB,
              text: "on:\n  pull_request_target:\n    types: [closed]\n  push:\njobs:\n  ci: {}\n",
            },
          ],
          required,
          runs: { "main-gate.yml:push": [OK_RUN] },
        }),
      );
      expect(gate.gaps).toEqual([
        unverified(
          "newest start 2026-12-07 on renovate/x",
          "add opened and synchronize to its `pull_request_target` types",
          ".github/workflows/main-gate.yml",
        ),
      ]);
      // Its branch reason names pull_request_target too.
      const gateBranch = await actionsGateVerdict(
        "reddoorla/x",
        fakeDeps({
          files: [
            {
              path: ".github/workflows/main-gate.yml",
              sha: MAIN_GATE_TEMPLATE_BLOB,
              text: "on:\n  pull_request_target:\n    branches: [staging]\n  push:\njobs:\n  ci: {}\n",
            },
          ],
          required,
          runs: { "main-gate.yml:push": [OK_RUN] },
        }),
      );
      expect(gateBranch.gaps).toEqual([
        unverified(
          "newest start 2026-12-07 on renovate/x",
          "let its `pull_request_target` trigger take PRs into main",
          ".github/workflows/main-gate.yml",
        ),
      ]);
      // With both PR events, main-gate.yml's reason is read from pull_request, as any file's is.
      const gateBoth = await actionsGateVerdict(
        "reddoorla/x",
        fakeDeps({
          files: [
            {
              path: ".github/workflows/main-gate.yml",
              sha: MAIN_GATE_TEMPLATE_BLOB,
              text: "on:\n  pull_request:\n    branches: [staging]\n  pull_request_target:\n    types: [closed]\n  push:\njobs:\n  ci: {}\n",
            },
          ],
          required,
          runs: { "main-gate.yml:push": [OK_RUN] },
        }),
      );
      expect(gateBoth.gaps).toEqual([
        unverified(
          "newest start 2026-12-07 on renovate/x",
          "let its `pull_request` trigger take PRs into main",
          ".github/workflows/main-gate.yml",
        ),
      ]);
      // A branch filter this cannot evaluate gives no branch reason: only the types reason.
      expect(
        (await verdict("  pull_request:\n    branches: ['rel?']\n    types: [closed]\n  push:"))
          .gaps,
      ).toEqual([
        unverified(
          "newest start 2026-12-07 on renovate/x",
          "add opened and synchronize to its `pull_request` types",
        ),
      ]);
      // A trigger that takes main but runs only on close posts nothing on an open PR.
      for (const types of ["[closed]", "[labeled, closed]"]) {
        const deps = pushDeps(`  pull_request:\n    types: ${types}\n  push:`);
        expect((await actionsGateVerdict("reddoorla/x", deps)).gaps, types).toEqual([
          unverified(
            "newest start 2026-12-07 on renovate/x",
            "add opened and synchronize to its `pull_request` types",
          ),
        ]);
        expect(deps.runReads, types).toEqual(["ci.yml:push"]);
      }
      // pull_request is read first: only the forbidden pull_request_target could take the
      // other advice (F1).
      const mixed = await verdict(
        "  pull_request:\n    branches: [staging]\n  pull_request_target:\n    types: [closed]\n  push:",
      );
      expect(mixed.gaps[1]).toBe(
        unverified(
          "newest start 2026-12-07 on renovate/x",
          "let its `pull_request` trigger take PRs into main",
        ),
      );
      // Both reasons, when both apply.
      expect(
        (await verdict("  pull_request:\n    branches: [staging]\n    types: [closed]\n  push:"))
          .gaps,
      ).toEqual([
        unverified(
          "newest start 2026-12-07 on renovate/x",
          "let its `pull_request` trigger take PRs into main, and add opened and synchronize to its `pull_request` types",
        ),
      ]);
      // The some-reach line names the same reason (F2).
      expect(
        (
          await verdict(
            "  pull_request:\n    branches: [staging]\n  push:\n    branches: [main, staging]",
            { runs: { "ci.yml:push": [] } },
          )
        ).gaps,
      ).toEqual([
        'required check "ci" comes from .github/workflows/ci.yml, which posts it on a PR\'s head only through push to staging, so a PR into main from any other branch has no check on its head and waits with no red. Fix, any one of: (1) let its `pull_request` trigger take PRs into main; (2) let its push take every branch.',
      ]);
    });

    it("is judged like a PR poster: disabled, unregistered, or unable to start", async () => {
      expect(
        (
          await verdict("  push:", {
            states: { "ci.yml": { present: true, state: "disabled_manually" } },
          })
        ).gaps,
      ).toEqual([
        'required check "ci" comes from .github/workflows/ci.yml, which is disabled_manually, so it never reports and PRs into main wait. Fix: `gh workflow enable ci.yml -R reddoorla/x`.',
      ]);
      expect((await verdict("  push:", { states: { "ci.yml": { present: false } } })).gaps).toEqual(
        [
          'required check "ci" comes from .github/workflows/ci.yml, which Actions has not registered (unverified, not clean)',
        ],
      );
      const broken = [
        run("startup_failure", "2026-12-07T05:00:00Z", "claude/a", "u-a"),
        run("startup_failure", "2026-12-07T04:00:00Z", "renovate/b", "u-b"),
      ];
      expect((await verdict("  push:", { runs: { "ci.yml:push": broken } })).gaps).toEqual([
        'required check "ci" cannot start: the newest decisive push run of .github/workflows/ci.yml on each of the two latest branches is startup_failure (2026-12-07, u-a). It posts no check run, so PRs into main wait with no red; the run page names the cause.',
      ]);
      expect(
        (await verdict("  push:", { runs: { "ci.yml:push": broken.slice(0, 1) } })).gaps[0],
      ).toMatch(
        /every decisive push run of .* on claude\/a since 2026-12-07 is startup_failure .* no other branch has had a decisive run since/,
      );
      expect((await verdict("  push:\n    paths: ['src/**']")).gaps[0]).toMatch(
        /which runs on push only when listed files change \(a paths filter\)/,
      );
    });

    it("its push side counts when the same file's pull_request trigger excludes the base", async () => {
      const deps = pushDeps("  push:\n  pull_request:\n    branches: [staging]");
      expect((await actionsGateVerdict("reddoorla/x", deps)).gaps).toEqual([
        unverified(
          "newest start 2026-12-07 on renovate/x",
          "let its `pull_request` trigger take PRs into main",
        ),
      ]);
      expect(deps.runReads).toEqual(["ci.yml:push"]);
    });

    it("an expression-named job in a push workflow that reaches PR heads leaves the check unverified", async () => {
      const jobs = "  t:\n    name: ci-${{ matrix.node }}";
      expect((await verdict("  push:", { jobs })).gaps).toEqual([
        'required check "ci" on main: no workflow that was read posts it, but .github/workflows/ci.yml names a job with an expression, so whether it can report was not judged (unverified, not clean)',
      ]);
      expect((await verdict("  push:\n    branches: [main]", { jobs })).gaps).toEqual([
        expect.stringMatching(forever),
      ]);
    });
  });

  it("a workflow that only runs when a PR closes is not a poster beside a new one", async () => {
    const v = await actionsGateVerdict(
      "reddoorla/x",
      fakeDeps({
        files: [
          {
            path: ".github/workflows/ci.yml",
            sha: "1",
            text: "on: pull_request\njobs:\n  build: {}\n",
          },
          {
            path: ".github/workflows/cleanup.yml",
            sha: "2",
            text: "on:\n  pull_request:\n    types: [closed]\njobs:\n  build: {}\n",
          },
        ],
        required: [{ context: "build", integrationId: GITHUB_ACTIONS_APP_ID }],
        runs: { "ci.yml:pull_request": [] },
      }),
    );
    expect(v.gaps).toEqual([]);
    expect(v.notes).toEqual([
      'required check "build" has no completed pull_request run of ci.yml yet',
    ]);
  });

  it("of a workflow's two PR events, one that runs only on close is not read", async () => {
    const deps = fakeDeps({
      files: [
        {
          path: ".github/workflows/main-gate.yml",
          sha: MAIN_GATE_TEMPLATE_BLOB,
          text: "on:\n  pull_request:\n    types: [closed]\n  pull_request_target:\njobs:\n  main-gate: {}\n",
        },
      ],
      required: [{ context: "main-gate", integrationId: GITHUB_ACTIONS_APP_ID }],
      runs: { "main-gate.yml:pull_request_target": [OK_RUN] },
    });
    const v = await actionsGateVerdict("reddoorla/x", deps);
    expect(v.gaps).toEqual([]);
    expect(deps.runReads).toEqual(["main-gate.yml:pull_request_target"]);
  });

  it("a poster that started on one event is tried, though another event has no runs", async () => {
    const v = await actionsGateVerdict(
      "reddoorla/espada",
      fakeDeps({
        files: [
          ESPADA_FILES[0]!,
          {
            path: ".github/workflows/both.yml",
            sha: "4",
            text: "on: [pull_request, pull_request_target]\njobs:\n  ci: { uses: ./x.yml }\n",
          },
        ],
        required: [{ context: "ci / ci", integrationId: null }],
        runs: {
          "ci.yml:pull_request": [
            run("startup_failure", "2026-12-06T01:00:00Z", "a"),
            run("startup_failure", "2026-12-06T00:00:00Z", "b"),
          ],
          "both.yml:pull_request": [],
          "both.yml:pull_request_target": [OK_RUN],
        },
      }),
    );
    expect(v.gaps).toEqual([
      ".github/workflows/both.yml runs on pull_request_target, which only main-gate.yml may use: it runs with the base repo's token on a PR's input. Fix: move it to pull_request; an exception needs a code change in src/audits/actions-gate.ts.",
    ]);
    expect(v.notes.some((n) => n.startsWith("(not needed while .github/workflows/both.yml"))).toBe(
      true,
    );
  });

  it("a repo with no workflows and no required checks reads clean and silent", async () => {
    const v = await actionsGateVerdict("reddoorla/x", fakeDeps({ files: [], required: [] }));
    expect(v).toEqual({ gaps: [], notes: [] });
  });

  const base = (path: string, on: string, jobs = "ci: {}") => ({
    path: `.github/workflows/${path}`,
    sha: path,
    text: `on:\n${on}\njobs:\n  ${jobs}\n`,
  });
  const CI = [{ context: "ci", integrationId: GITHUB_ACTIONS_APP_ID }];

  it("a plain job does not clear a reusable call's check (#2353)", async () => {
    const v = await actionsGateVerdict(
      "reddoorla/x",
      fakeDeps({
        files: [
          base("lint.yml", "  pull_request:"),
          base("ci.yml", "  pull_request:", "ci: { uses: ./x.yml }"),
        ],
        required: [{ context: "ci / ci", integrationId: GITHUB_ACTIONS_APP_ID }],
        runs: {
          "lint.yml:pull_request": [OK_RUN],
          "ci.yml:pull_request": [
            run("startup_failure", "2026-12-07T05:00:00Z", "a"),
            run("startup_failure", "2026-12-07T04:00:00Z", "b"),
          ],
        },
      }),
    );
    expect(v.gaps).toEqual([
      expect.stringMatching(/^required check "ci \/ ci" cannot start: .*ci\.yml/),
    ]);
  });

  it("the hold still shows when the newest verdict is one branch's own failure to start (#2354)", async () => {
    const v = await actionsGateVerdict(
      "reddoorla/x",
      fakeDeps({
        files: [base("ci.yml", "  pull_request:")],
        required: CI,
        runs: {
          "ci.yml:pull_request": [
            run("action_required", "2026-12-20T02:00:00Z", "p"),
            run("action_required", "2026-12-20T01:00:00Z", "q"),
            run("startup_failure", "2026-12-05T00:00:00Z", "a"),
            run("success", "2026-12-04T00:00:00Z", "b"),
            run("startup_failure", "2026-12-03T00:00:00Z", "a"),
          ],
        },
      }),
    );
    expect(v.gaps).toEqual([expect.stringMatching(/2 branches have .* waiting for approval/)]);
  });

  it("the branch that fails to start still counts as one of the held ones (#2354)", async () => {
    const v = await actionsGateVerdict(
      "reddoorla/x",
      fakeDeps({
        files: [base("ci.yml", "  pull_request:")],
        required: CI,
        runs: {
          "ci.yml:pull_request": [
            run("action_required", "2026-12-20T02:00:00Z", "a"),
            run("action_required", "2026-12-20T01:00:00Z", "p"),
            run("startup_failure", "2026-12-05T00:00:00Z", "a"),
            run("success", "2026-12-04T00:00:00Z", "b"),
            run("startup_failure", "2026-12-03T00:00:00Z", "a"),
          ],
        },
      }),
    );
    expect(v.gaps).toEqual([expect.stringMatching(/2 branches have .* waiting for approval/)]);
  });

  it("a disabled producer whose PR trigger leaves main out names both (#2357)", async () => {
    const v = await actionsGateVerdict(
      "reddoorla/x",
      fakeDeps({
        files: [base("ci.yml", "  pull_request:\n    branches: [develop]")],
        required: CI,
        states: { "ci.yml": { present: true, state: "disabled_manually" } },
      }),
    );
    expect(v.gaps).toEqual([
      expect.stringMatching(
        /^required check "ci" .* is disabled_manually, .*`gh workflow enable ci\.yml -R reddoorla\/x`\. Its pull request triggers also take no PR into main: .*\.$/,
      ),
    ]);
  });

  it("a disabled producer with another trigger that takes main is not said to take none (#2357)", async () => {
    const v = await actionsGateVerdict(
      "reddoorla/x",
      fakeDeps({
        files: [base("ci.yml", "  pull_request:\n    branches: [develop]\n  pull_request_target:")],
        required: CI,
        states: { "ci.yml": { present: true, state: "disabled_manually" } },
      }),
    );
    const line = v.gaps.find((g) => g.includes("disabled_manually"))!;
    expect(line).not.toContain("take no PR into main");
  });

  it("a strategy given whole as an expression may be a matrix, so its legs are not refused (#2353)", () => {
    const wf = parseWorkflow(
      "on: pull_request\njobs:\n  test:\n    strategy: ${{ fromJSON(inputs.s) }}\n    runs-on: x\n    steps: []\n",
    );
    expect(wf!.jobs).toEqual([{ name: "test", calls: false, matrix: true }]);
  });

  it("runs waiting for approval on two branches, newer than the last verdict, are a gap (#2354)", async () => {
    const held = (n: number, branch: string) =>
      run("action_required", `2026-12-07T0${n}:00:00Z`, branch, `held-${n}`);
    const old = run("success", "2026-12-01T00:00:00Z", "old");
    const verdict = (event: string, runs: WorkflowRun[]) =>
      actionsGateVerdict(
        "reddoorla/x",
        fakeDeps({
          files: [base("main-gate.yml", `  ${event}:`)].map((f) => ({
            ...f,
            sha: MAIN_GATE_TEMPLATE_BLOB,
          })),
          required: CI,
          runs: { [`main-gate.yml:${event}`]: runs },
        }),
      );
    for (const event of ["pull_request", "pull_request_target"]) {
      expect((await verdict(event, [held(3, "a"), held(2, "b"), old])).gaps, event).toEqual([
        `required check "ci": 2 branches have ${event} runs of .github/workflows/main-gate.yml waiting for approval (action_required, newest 2026-12-07, held-3), and no completed run has passed or failed its jobs since, so they post no check and PRs into main wait with no red. Fix: approve the runs, and check the repo's Settings, Actions, General for the approval rule that holds them.`,
      ]);
      // Nothing decisive at all is the same hold.
      expect((await verdict(event, [held(3, "a"), held(2, "b")])).gaps[0], event).toMatch(
        /waiting for approval/,
      );
      // One branch's hold is its own, and holds older than a verdict are over.
      expect((await verdict(event, [held(3, "a"), held(2, "a"), old])).gaps, event).toEqual([]);
      expect(
        (await verdict(event, [run("success", "2026-12-08T00:00:00Z"), held(3, "a"), held(2, "b")]))
          .gaps,
        event,
      ).toEqual([]);
      // A newcomer's fork is held by GitHub's own default: no gap, from one fork or several.
      const fork = (n: number, branch: string, headRepo: string | null) => ({
        ...held(n, branch),
        headRepo,
      });
      const forks = [fork(3, "a", "x/one"), fork(2, "b", "x/one"), fork(1, "c", null)];
      expect((await verdict(event, [...forks, old])).gaps, event).toEqual([]);
      const own = [fork(3, "a", "reddoorla/x"), fork(2, "b", "reddoorla/x")];
      expect((await verdict(event, [...own, old])).gaps[0], event).toMatch(
        /2 branches have .* waiting for approval/,
      );
      // A file that cannot start is the worse news, and keeps its own line.
      const broken = [
        run("startup_failure", "2026-12-06T00:00:00Z", "c"),
        run("startup_failure", "2026-12-05T00:00:00Z", "d"),
      ];
      expect(
        (await verdict(event, [held(3, "a"), held(2, "b"), ...broken])).gaps[0],
        event,
      ).toMatch(/cannot start/);
    }
  });

  it("two forks' branches of one name are two branches (#2350)", () => {
    const fork = (headRepo: string, createdAt: string): WorkflowRun => ({
      ...run("startup_failure", createdAt, "main"),
      headRepo,
    });
    const runs = [
      fork("one/x", "2026-12-07T03:00:00Z"),
      fork("two/x", "2026-12-07T02:00:00Z"),
      run("success", "2026-12-06T00:00:00Z", "c"),
    ];
    expect(startVerdictPerBranch(runs)).toEqual({ state: "startup_failure", run: runs[0] });
    expect(startVerdictPerBranch([runs[0]!, fork("one/x", "2026-12-07T02:00:00Z")]).state).toBe(
      "one_branch",
    );
  });

  it("names a fork's branch with its repo, and the repo's own without (#2350)", async () => {
    const line = async (headRepo: string) =>
      (
        await actionsGateVerdict(
          "reddoorla/x",
          fakeDeps({
            files: [base("ci.yml", "  pull_request:")],
            required: CI,
            runs: {
              "ci.yml:pull_request": [
                { ...run("startup_failure", "2026-12-07T03:00:00Z", "main"), headRepo },
              ],
            },
          }),
        )
      ).gaps[0];
    expect(await line("one/x")).toContain("on one/x:main since");
    expect(await line("reddoorla/x")).toContain("on main since");
  });

  it("names every problem of one trigger, and the PR trigger beside a push that cannot start (#2357)", async () => {
    const both = await actionsGateVerdict(
      "reddoorla/x",
      fakeDeps({
        files: [base("ci.yml", "  pull_request:\n    types: [opened]\n    paths: [src/**]")],
        required: CI,
        runs: { "ci.yml:pull_request": [OK_RUN] },
      }),
    );
    expect(both.gaps).toEqual([
      expect.stringMatching(/Fix: add synchronize to its types\.$/),
      expect.stringMatching(/a paths filter.* Fix: drop the paths filter/),
    ]);
    const broken = [
      run("startup_failure", "2026-12-07T05:00:00Z", "a"),
      run("startup_failure", "2026-12-07T04:00:00Z", "b"),
    ];
    const push = await actionsGateVerdict(
      "reddoorla/x",
      fakeDeps({
        files: [
          base("ci.yml", "  pull_request:\n    branches: [staging]\n    types: [closed]\n  push:"),
        ],
        required: CI,
        runs: { "ci.yml:push": broken },
      }),
    );
    expect(push.gaps).toEqual([
      expect.stringMatching(
        /cannot start: .* Its pull request triggers also take no PR into main: let its `pull_request` trigger take PRs into main, and add opened and synchronize to its `pull_request` types\.$/,
      ),
    ]);
  });

  it("numbers a some-reach push's fixes, so the and inside one is not read into the or (#2358)", async () => {
    const v = await actionsGateVerdict(
      "reddoorla/x",
      fakeDeps({
        files: [
          base(
            "ci.yml",
            "  pull_request:\n    branches: [staging]\n    types: [closed]\n  push:\n    branches: [main, staging]",
          ),
        ],
        required: CI,
        runs: { "ci.yml:push": [] },
      }),
    );
    expect(v.gaps[0]).toMatch(
      /Fix, any one of: \(1\) let its `pull_request` trigger take PRs into main, and add opened and synchronize to its `pull_request` types; \(2\) let its push take every branch\.$/,
    );
  });

  describe("pull_request_target on another branch PRs target (#2341)", () => {
    const espada = (otherFiles: NonNullable<Parameters<typeof fakeDeps>[0]["otherFiles"]>) =>
      fakeDeps({ runs: TODAY_RUNS, otherFiles });
    const prt = (branches: string) => base("label.yml", `  pull_request_target:${branches}`);

    it("a file only on staging that takes PRs into staging is a gap", async () => {
      const v = await actionsGateVerdict("reddoorla/espada", espada({ staging: [prt("")] }));
      expect(v.gaps).toEqual([
        ".github/workflows/label.yml on staging runs on pull_request_target for PRs into staging, which only the template main-gate.yml may use: it runs with the base repo's token on a PR's input. Fix: move it to pull_request on staging.",
      ]);
    });

    it("reads the branches it is given beside staging, and names an unreadable one", async () => {
      const v = await actionsGateVerdict(
        "reddoorla/espada",
        espada({ next: [prt("")], staging: new Error("HTTP 500") }),
        ["staging", "next", "main"],
      );
      expect(v.gaps).toEqual([
        "workflow files on staging unreadable — HTTP 500 (unverified, not clean)",
        expect.stringMatching(
          /^\.github\/workflows\/label\.yml on next runs on pull_request_target/,
        ),
      ]);
    });

    it("the same copies as main, the template, a filter that leaves staging out and other events are clean", async () => {
      const v = await actionsGateVerdict(
        "reddoorla/espada",
        espada({
          staging: [
            ...ESPADA_FILES,
            prt("\n    branches: [main]"),
            base("content-check.yml", "  pull_request:"),
          ],
        }),
      );
      expect(v.gaps).toEqual([]);
    });

    it.each([
      ["the template", MAIN_GATE_TEMPLATE_BLOB],
      ["the template before it", MAIN_GATE_PREVIOUS_BLOB],
    ])("%s only on staging, and one copy on both branches, add no line", async (_which, sha) => {
      const files = [prt("")];
      const v = await actionsGateVerdict(
        "reddoorla/x",
        fakeDeps({
          files,
          required: [],
          otherFiles: {
            staging: [
              ...files,
              {
                ...base("main-gate.yml", "  pull_request_target:"),
                sha,
              },
            ],
          },
        }),
      );
      expect(v.gaps).toEqual([expect.stringMatching(/^\.github\/workflows\/label\.yml runs on/)]);
    });

    it("a file on staging that cannot be parsed is unverified", async () => {
      const bad = { path: ".github/workflows/x.yml", sha: "9", text: "on: [unclosed\n" };
      const v = await actionsGateVerdict("reddoorla/espada", espada({ staging: [bad] }));
      expect(v.gaps).toEqual([
        expect.stringMatching(/x\.yml on staging could not be parsed.*\(unverified, not clean\)$/),
      ]);
    });
  });

  describe("open PRs with no run of a required check (#2342)", () => {
    const espada = (pulls: Record<number, string[]> | Error) =>
      actionsGateVerdict("reddoorla/espada", fakeDeps({ runs: TODAY_RUNS, pulls }));

    it("are counted and named in a note, never a gap", async () => {
      const v = await espada({
        7: ["ci / ci"],
        8: ["ci / ci", "main-gate", "other"],
        9: [],
      });
      expect(v.gaps).toEqual([]);
      expect(v.notes.at(-1)).toBe(
        "2 open PR(s) into main have no run of a required check on their newest commit and wait until one runs (#7, #9)",
      );
    });

    it("keep the PRs already counted when one PR's checks cannot be read", async () => {
      const deps = fakeDeps({ runs: TODAY_RUNS, pulls: { 7: [], 8: [], 9: [] } });
      const read = deps.checkRunNames;
      deps.checkRunNames = async (repo, sha) => {
        if (sha === "sha8") throw new Error("HTTP 502");
        return read(repo, sha);
      };
      const v = await actionsGateVerdict("reddoorla/espada", deps);
      expect(v.notes.at(-1)).toBe(
        "2 open PR(s) into main have no run of a required check on their newest commit and wait until one runs (#7, #9); the checks on #8 were not read — HTTP 502",
      );
    });

    it("say nothing when every PR has its checks, and say so when they cannot be read", async () => {
      expect((await espada({ 8: ["ci / ci", "main-gate"] })).notes).toHaveLength(2);
      const v = await espada(new Error("HTTP 403"));
      expect(v.gaps).toEqual([]);
      expect(v.notes.at(-1)).toBe(
        "open PRs still waiting on a required check were not counted — HTTP 403",
      );
    });

    it("leaves out a required context no workflow posts: it is a commit status, not a check run", async () => {
      const v = await actionsGateVerdict(
        "reddoorla/x",
        fakeDeps({
          files: [],
          required: [{ context: "netlify/deploy", integrationId: null }],
          pulls: { 7: [] },
        }),
      );
      expect(v.notes).toEqual([]);
    });
  });
});
