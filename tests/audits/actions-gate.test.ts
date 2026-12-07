import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, it, expect } from "vitest";
import {
  actionsGateVerdict,
  contextFromJob,
  GITHUB_ACTIONS_APP_ID,
  MAIN_GATE_TEMPLATE_BLOB,
  MAIN_GATE_TEMPLATE_PATH,
  parseWorkflow,
  startVerdict,
  type ActionsGateDeps,
  type RequiredCheck,
  type WorkflowFile,
  type WorkflowRun,
} from "../../src/audits/actions-gate.js";

/** reddoorla/espada's real main-gate runs (see the fixture's `source`). The
 *  three readings #2337 asks for are cuts of that one history:
 *   - 12-05: up to the probe run that was still startup_failure at 11:00am PT;
 *   - 12-06: up to the first re-triggered PRs after the org policy landed;
 *   - 12-06 evening: up to a burst of Dependabot PRs the gate refuses (failure);
 *   - today: everything, the newest a Renovate PR it passed at 8:53pm PT 12-06. */
const fixture = JSON.parse(
  readFileSync(
    new URL("../fixtures/actions-gate/espada-main-gate-runs.json", import.meta.url),
    "utf8",
  ),
) as { workflow_runs: Array<{ created_at: string; conclusion: string; html_url: string }> };
const ALL_RUNS: WorkflowRun[] = fixture.workflow_runs.map((r) => ({
  conclusion: r.conclusion,
  createdAt: r.created_at,
  url: r.html_url,
}));
const upTo = (iso: string) => ALL_RUNS.filter((r) => r.createdAt <= iso);
const RUNS_1205 = upTo("2026-12-05T19:00:58Z");
const RUNS_1206 = upTo("2026-12-06T17:13:05Z");
const RUNS_REFUSED = upTo("2026-12-06T19:38:27Z");
const PROBE_1205 = "https://github.com/reddoorla/espada/actions/runs/47557084647";

const TEMPLATE = readFileSync(new URL(`../../${MAIN_GATE_TEMPLATE_PATH}`, import.meta.url), "utf8");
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
const OK_RUN: WorkflowRun = {
  conclusion: "success",
  createdAt: "2026-12-07T04:00:00Z",
  url: "u-ci",
};

function fakeDeps(opts: {
  files?: Array<WorkflowFile & { text: string | null }>;
  required?: RequiredCheck[];
  runs?: Record<string, WorkflowRun[] | null | Error>;
  throwOn?: "list" | "required";
}): ActionsGateDeps & { runReads: string[] } {
  const files = opts.files ?? [
    { path: ".github/workflows/ci.yml", sha: "61b6a333", text: CI_YML },
    { path: ".github/workflows/main-gate.yml", sha: MAIN_GATE_TEMPLATE_BLOB, text: TEMPLATE },
  ];
  const runReads: string[] = [];
  return {
    runReads,
    defaultBranch: async () => "main",
    requiredStatusChecks: async () => {
      if (opts.throwOn === "required") throw new Error("rules read refused (HTTP 403)");
      return opts.required ?? ESPADA_REQUIRED;
    },
    listWorkflowFiles: async () => {
      if (opts.throwOn === "list") throw new Error("contents read refused (HTTP 403)");
      return files.map(({ path, sha }) => ({ path, sha }));
    },
    repoTextFile: async (_repo, path) => files.find((f) => f.path === path)?.text ?? null,
    workflowRuns: async (_repo, file) => {
      runReads.push(file);
      const hit = (opts.runs ?? {})[file];
      if (hit instanceof Error) throw hit;
      if (hit === undefined) throw new Error(`fixture has no runs for ${file}`);
      return hit;
    },
  };
}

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

  it("reads the 12-06 recovery clean, with 21 startup_failures still older in the window", () => {
    expect(RUNS_1206.filter((r) => r.conclusion === "startup_failure").length).toBe(21);
    const v = startVerdict(RUNS_1206);
    expect(v.state).toBe("starts");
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
    const runs: WorkflowRun[] = [
      { conclusion: "cancelled", createdAt: "2026-12-06T03:00:00Z", url: "c" },
      { conclusion: "skipped", createdAt: "2026-12-06T02:00:00Z", url: "s" },
      { conclusion: "startup_failure", createdAt: "2026-12-06T01:00:00Z", url: "sf" },
    ];
    expect(startVerdict(runs)).toEqual({ state: "startup_failure", run: runs[2] });
  });

  it("reports a window with no verdict, and no runs at all, as their own states", () => {
    const cancelled: WorkflowRun[] = [
      { conclusion: "cancelled", createdAt: "2026-12-06T03:00:00Z", url: "c" },
    ];
    expect(startVerdict(cancelled)).toEqual({
      state: "no_verdict",
      completed: 1,
      run: cancelled[0],
    });
    expect(startVerdict([])).toEqual({ state: "no_runs" });
  });
});

describe("parseWorkflow", () => {
  it("reads all three shapes of on:", () => {
    expect(parseWorkflow("on: pull_request_target\njobs: {}\n")?.events).toEqual([
      "pull_request_target",
    ]);
    expect(parseWorkflow("on: [push, pull_request_target]\n")?.events).toEqual([
      "push",
      "pull_request_target",
    ]);
    expect(parseWorkflow(TEMPLATE)?.events).toEqual(["pull_request_target"]);
    expect(parseWorkflow(CI_YML)?.events).toEqual(["pull_request", "push"]);
  });

  it("accepts the YAML 1.1 reading of `on` as true", () => {
    expect(parseWorkflow("true:\n  pull_request_target: {}\n")?.events).toEqual([
      "pull_request_target",
    ]);
  });

  it("names jobs by name:, else by id, and leaves out expression names", () => {
    const wf = parseWorkflow(
      "on: push\njobs:\n  a:\n    name: Build site\n  b: {}\n  c:\n    name: ${{ matrix.os }}\n",
    );
    expect(wf?.checkNames).toEqual(["Build site", "b"]);
    expect(parseWorkflow(TEMPLATE)?.checkNames).toEqual(["main-gate"]);
  });

  it("is null for a file that is not a YAML mapping", () => {
    expect(parseWorkflow("on: [unclosed\n")).toBeNull();
    expect(parseWorkflow("- a list\n")).toBeNull();
  });
});

describe("contextFromJob", () => {
  it("matches a job, a reusable-workflow call and a matrix leg, and nothing looser", () => {
    expect(contextFromJob("main-gate", "main-gate")).toBe(true);
    expect(contextFromJob("ci / ci", "ci")).toBe(true);
    expect(contextFromJob("test (24)", "test")).toBe(true);
    expect(contextFromJob("cinder", "ci")).toBe(false);
    expect(contextFromJob("main-gate", "main")).toBe(false);
  });
});

describe("actionsGateVerdict", () => {
  it("12-05: one gap line naming the check, the workflow and the run", async () => {
    const deps = fakeDeps({ runs: { "ci.yml": [OK_RUN], "main-gate.yml": RUNS_1205 } });
    const v = await actionsGateVerdict("reddoorla/espada", deps);
    expect(v.gaps).toHaveLength(1);
    expect(v.gaps[0]).toMatch(/^required check "main-gate" cannot start: the newest run of/);
    expect(v.gaps[0]).toContain(".github/workflows/main-gate.yml is startup_failure");
    expect(v.gaps[0]).toContain(PROBE_1205);
    expect(v.notes).toEqual([
      'required check "ci / ci" starts (ci.yml: newest success 2026-12-07)',
    ]);
  });

  it("today: clean, with both checks shown passing", async () => {
    const deps = fakeDeps({ runs: { "ci.yml": [OK_RUN], "main-gate.yml": ALL_RUNS } });
    const v = await actionsGateVerdict("reddoorla/espada", deps);
    expect(v.gaps).toEqual([]);
    expect(v.notes).toEqual([
      'required check "ci / ci" starts (ci.yml: newest success 2026-12-07)',
      'required check "main-gate" starts (main-gate.yml: newest success 2026-12-07)',
    ]);
    expect(deps.runReads).toEqual(["ci.yml", "main-gate.yml"]);
  });

  it("flags a second workflow on pull_request_target, and only that one", async () => {
    const deps = fakeDeps({
      files: [
        { path: ".github/workflows/ci.yml", sha: "61b6a333", text: CI_YML },
        { path: ".github/workflows/main-gate.yml", sha: MAIN_GATE_TEMPLATE_BLOB, text: TEMPLATE },
        {
          path: ".github/workflows/preview.yml",
          sha: "b0b0",
          text: "on:\n  pull_request_target:\n    types: [opened]\njobs:\n  preview: {}\n",
        },
      ],
      runs: { "ci.yml": [OK_RUN], "main-gate.yml": ALL_RUNS },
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
      files: [
        { path: ".github/workflows/ci.yml", sha: "61b6a333", text: CI_YML },
        { path: ".github/workflows/main-gate.yml", sha: drifted, text: TEMPLATE },
      ],
      runs: { "ci.yml": [OK_RUN], "main-gate.yml": ALL_RUNS },
    });
    const v = await actionsGateVerdict("reddoorla/espada", deps);
    expect(v.gaps).toHaveLength(1);
    expect(v.gaps[0]).toMatch(
      /^\.github\/workflows\/main-gate\.yml is not the runbook's main-gate/,
    );
  });

  it("a check pinned to Actions that no workflow posts is a gap; an unpinned one is not judged", async () => {
    const deps = fakeDeps({
      required: [
        { context: "e2e", integrationId: GITHUB_ACTIONS_APP_ID },
        { context: "netlify/deploy", integrationId: null },
        { context: "ci / ci", integrationId: 12345 }, // another app's check of the same name
      ],
      runs: {},
    });
    const v = await actionsGateVerdict("reddoorla/espada", deps);
    expect(v.gaps).toEqual([
      'required check "e2e" on main is pinned to GitHub Actions, but no workflow in .github/workflows posts it, so it can never report',
    ]);
    expect(deps.runReads).toEqual([]);
  });

  it("an unregistered workflow, a window with no verdict, and a refused read are unverified, not clean", async () => {
    const unregistered = await actionsGateVerdict(
      "reddoorla/espada",
      fakeDeps({ runs: { "ci.yml": [OK_RUN], "main-gate.yml": null } }),
    );
    expect(unregistered.gaps).toEqual([
      'required check "main-gate" comes from .github/workflows/main-gate.yml, which Actions has not registered (unverified, not clean)',
    ]);

    const cancelled: WorkflowRun = {
      conclusion: "cancelled",
      createdAt: "2026-12-06T00:00:00Z",
      url: "c",
    };
    const noVerdict = await actionsGateVerdict(
      "reddoorla/espada",
      fakeDeps({ runs: { "ci.yml": [OK_RUN], "main-gate.yml": [cancelled] } }),
    );
    expect(noVerdict.gaps[0]).toMatch(
      /none of the last 1 completed runs .* \(unverified, not clean\)/,
    );

    for (const throwOn of ["list", "required"] as const) {
      const refused = await actionsGateVerdict("reddoorla/espada", fakeDeps({ throwOn }));
      expect(refused.gaps).toHaveLength(1);
      expect(refused.gaps[0]).toMatch(
        /^required-check startup unverified — .*HTTP 403.*\(unverified, not clean\)$/,
      );
    }

    const runsRefused = await actionsGateVerdict(
      "reddoorla/espada",
      fakeDeps({ runs: { "ci.yml": [OK_RUN], "main-gate.yml": new Error("runs read refused") } }),
    );
    expect(runsRefused.gaps).toEqual([
      "required-check startup unverified — runs read refused (unverified, not clean)",
    ]);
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

  it("a repo with no workflows and no required checks reads clean and silent", async () => {
    const v = await actionsGateVerdict("reddoorla/x", fakeDeps({ files: [], required: [] }));
    expect(v).toEqual({ gaps: [], notes: [] });
  });
});
