import { describe, it, expect } from "vitest";
import {
  ciOf,
  classify,
  groupOf,
  holdLine,
  openDecisionPrs,
  previewUrl,
  sortRows,
  type CheckRun,
  type ListedPr,
  type MergeRow,
} from "../../src/dashboard/merges.js";

const run = (name: string, conclusion: string | null, over: Partial<CheckRun> = {}): CheckRun => ({
  name,
  appId: 15368,
  status: conclusion === null ? "in_progress" : "completed",
  conclusion,
  startedAt: "2026-12-26T15:30:00Z",
  ...over,
});

describe("ciOf", () => {
  it("is green when every check passed, neutral and skipped ones included", () => {
    expect(
      ciOf([run("ci / ci", "success"), run("Pages", "neutral"), run("x", "skipped")], [], []),
    ).toEqual({ state: "green" });
  });

  it("is running while a check has not finished", () => {
    expect(ciOf([run("ci / ci", "success"), run("smoke", null)], [], [])).toEqual({
      state: "running",
      waiting: ["smoke"],
    });
  });

  it("names a failing check, and red beats running", () => {
    expect(ciOf([run("ci / ci", "failure"), run("smoke", null)], [], [])).toEqual({
      state: "red",
      failing: ["ci / ci"],
    });
    for (const c of ["timed_out", "cancelled", "action_required", "startup_failure", "stale"]) {
      expect(ciOf([run("ci / ci", c), run("other", "success")], [], [])).toEqual({
        state: "red",
        failing: ["ci / ci"],
      });
    }
  });

  it("does not let a pass hide a failure of the same name from the other event", () => {
    const later = { startedAt: "2026-12-26T15:40:00Z" };
    expect(ciOf([run("ci / ci", "failure"), run("ci / ci", "success", later)], [], []).state).toBe(
      "red",
    );
  });

  it("lets a newer run replace a cancelled one, and only a newer one", () => {
    const later = { startedAt: "2026-12-26T15:40:00Z" };
    expect(
      ciOf([run("ci / ci", "cancelled"), run("ci / ci", "success", later)], [], []).state,
    ).toBe("green");
    expect(
      ciOf([run("ci / ci", "cancelled", later), run("ci / ci", "success")], [], []).state,
    ).toBe("red");
  });

  it("lets a newer pass replace a failure only when GitHub calls the PR clean", () => {
    // alamo-anatomy#60: main-gate failed, then ran again on an edit and passed.
    const runs = [
      run("main-gate", "failure"),
      run("main-gate", "success", { startedAt: "2026-12-26T15:40:00Z" }),
    ];
    expect(ciOf(runs, [], [], true).state).toBe("green");
    expect(ciOf(runs, [], [], false).state).toBe("red");
    expect(ciOf([...runs].reverse(), [], [], true).state).toBe("green");
    const skipped = [runs[0]!, run("main-gate", "skipped", { startedAt: "2026-12-26T15:40:00Z" })];
    expect(ciOf([...skipped, run("lint", "success")], [], [], true).state).toBe("red");
    const older = [run("main-gate", "failure", { startedAt: "2026-12-26T15:50:00Z" }), runs[1]!];
    expect(ciOf(older, [], [], true).state).toBe("red");
  });

  it("waits for a required check that never reported", () => {
    const required = [
      { context: "ci / ci", appId: null },
      { context: "main-gate", appId: 15368 },
    ];
    expect(ciOf([run("ci / ci", "success")], [], required)).toEqual({
      state: "running",
      waiting: ["main-gate"],
    });
    // Another app's check of that name is not the required one, nor is a commit status.
    expect(
      ciOf(
        [run("ci / ci", "success"), run("main-gate", "success", { appId: 1 })],
        [{ context: "main-gate", state: "success" }],
        required,
      ).state,
    ).toBe("running");
    expect(ciOf([run("ci / ci", "success"), run("main-gate", "success")], [], required).state).toBe(
      "green",
    );
  });

  it("reads commit statuses too", () => {
    const ok = [run("ci / ci", "success")];
    expect(ciOf(ok, [{ context: "netlify", state: "pending" }], [])).toEqual({
      state: "running",
      waiting: ["netlify"],
    });
    expect(ciOf(ok, [{ context: "netlify", state: "error" }], [])).toEqual({
      state: "red",
      failing: ["netlify"],
    });
    expect(ciOf([], [{ context: "netlify", state: "success" }], []).state).toBe("green");
  });

  it("is none with nothing reported, or nothing that passed", () => {
    expect(ciOf([], [], [{ context: "ci / ci", appId: null }])).toEqual({ state: "none" });
    expect(ciOf([run("Pages changed", "neutral")], [], [])).toEqual({ state: "none" });
  });
});

const pr = (over: Partial<ListedPr> = {}): ListedPr => ({
  number: 7,
  title: "t",
  url: "u",
  body: "",
  byBot: false,
  headRef: "claude/x",
  baseRef: "main",
  sameRepo: true,
  openedAt: "2026-12-24T00:00:00Z",
  ...over,
});
const none = new Map<string, string>();

describe("classify", () => {
  it("takes a promotion, and only staging into main", () => {
    expect(classify("reddoorla/a", pr({ headRef: "staging" }), none)?.kind).toBe("promotion");
    expect(classify("reddoorla/a", pr({ headRef: "staging", baseRef: "x" }), none)).toBeNull();
    expect(classify("reddoorla/a", pr({ headRef: "main", baseRef: "staging" }), none)).toBeNull();
  });

  it("keeps a promotion or release off Ready while something comes first", () => {
    // reddoor-website#424: a promotion with an open question, held because it put a shop live.
    const maint = "reddoorla/reddoor-maintenance";
    const named = new Map([
      ["reddoorla/a#7", "ask.md"],
      [`${maint}#7`, "ask.md"],
    ]);
    const ask = { by: "decision", file: "ask.md" };
    const release = pr({ headRef: "changeset-release/main", byBot: true });
    expect(classify("reddoorla/a", pr({ headRef: "staging" }), named)).toEqual({
      kind: "promotion",
      held: ask,
    });
    expect(classify(maint, release, named)).toEqual({ kind: "release", held: ask });
    const body = "Do not merge until the client approves the shop.";
    expect(classify("reddoorla/a", pr({ headRef: "staging", body }), none)).toEqual({
      kind: "promotion",
      held: { by: "body", line: body, yours: false },
    });
    const his = pr({ headRef: "staging", body: "For the operator to merge." });
    expect(classify("reddoorla/a", his, none)).toEqual({ kind: "promotion", held: null });
  });

  it("takes maintenance's release PR, and that branch name nowhere else", () => {
    const release = pr({ headRef: "changeset-release/main", byBot: true });
    expect(classify("reddoorla/reddoor-maintenance", release, none)?.kind).toBe("release");
    expect(classify("reddoorla/a", release, none)).toBeNull();
  });

  it.each([
    ["Merging deploys `tbpfit.com`, so the merge is the operator's.", "Merging deploys tbpfit.com"],
    ["**For the operator to merge.** One fix", "For the operator to merge. One fix"],
    ["**The operator merges this; a worker never does.**", "The operator merges this"],
    [
      "**For the operator to read and land; no agent merges this.** Rule text",
      "For the operator to",
    ],
    ["Rule text. No agent merges this.", "No agent merges this."],
    ["Merge is the operator's, as the launch brief says", "Merge is the operator's"],
    ["Hold: the merge is the operator's (brief).", "the merge is the operator's"],
  ])("takes %j as the operator's to merge", (body, starts) => {
    const c = classify("reddoorla/a", pr({ body }), none);
    expect(c).toMatchObject({ kind: "held", held: { by: "body", yours: true } });
    expect(c?.held?.by === "body" && c.held.line.startsWith(starts)).toBe(true);
  });

  it.each([
    ["> **Hold: do not land until model sync is proven.** more", "Hold: do not land until"],
    ["**Hold: do not merge.** Per the operator's answer (a)", "Hold: do not merge. Per"],
    ["P1-122 · 🟡 **Do not merge yet: merging is the switch.** x", "Do not merge yet"],
    ["x\n\nIt waits for the operator.", "It waits for the operator."],
    ["**Round 5: dirty**, the fifth. **Held for the operator**: the file", "Held for the operator"],
    ["The number is a judgment, so this PR waits for the operator's word", "The number is a"],
    ["For the operator to merge.\nDo not merge until 5pm.", "Do not merge until 5pm."],
    ["The merge is the operator's.\nHold: lands after #9.", "Hold: lands after #9."],
    ["For the operator to merge, but do not merge before #12 lands.", "For the operator to merge"],
    ["The merge is the operator's (do not merge before the DNS move).", "The merge is"],
    ["For the operator to merge.\nPlease do not merge this yet.", "Please do not merge"],
    ["The merge is the operator's. Not to be merged until it is answered.", "Not to be merged"],
    ['The page breaks at 27" wide. **Do not merge** until the 30" one is checked.', "Do not merge"],
    ["## ⚠️ Before merging: create the staging ruleset (yours)", "Before merging: create"],
    ["For the operator to merge, but do not land before #12.", "For the operator to merge"],
    ["Hold: until DNS moves, then the merge is the operator's.", "Hold: until DNS moves"],
    ["For the operator to merge.\n```pnpm test``` ok\nDo not merge until #12.", "Do not merge"],
  ])("takes %j as held, with something before the merge", (body, starts) => {
    const c = classify("reddoorla/a", pr({ body }), none);
    expect(c).toMatchObject({ kind: "held", held: { by: "body", yours: false } });
    expect(c?.held?.by === "body" && c.held.line.startsWith(starts)).toBe(true);
  });

  // Real lines from maintenance PRs that were not held.
  it.each([
    "Round 5 was clean, so it is not held for the operator; it is not a sixth round.",
    "The secret itself is the operator's to set.",
    "#2439, #2440 and #2441, which wait for the operator, touch the same file.",
    "This is the operator's answer 3(a).",
    "The release that ships it (`chore(release): version packages`) is the operator's to merge.",
    "```\nDo not merge\n```",
    "````\n```\nDo not merge\n```\nDo not merge\n````",
    '- **Something comes first**, never Ready: "do not merge", "held for the operator"',
    "| 14 | `x` | **Held for the operator**: the file | red |",
    "Rename the check. `Do not merge` was its old name.",
  ])("leaves out %j", (body) => {
    expect(classify("reddoorla/a", pr({ body }), none)).toBeNull();
  });

  it("leaves out an ordinary PR, a bot's body and a fork's", () => {
    const body = "Hold: do not merge";
    expect(classify("reddoorla/a", pr({ body: "The operator asked for this." }), none)).toBeNull();
    expect(classify("reddoorla/a", pr({ body, byBot: true }), none)).toBeNull();
    expect(classify("reddoorla/a", pr({ body, sameRepo: false }), none)).toBeNull();
    expect(classify("reddoorla/a", pr({ headRef: "staging", sameRepo: false }), none)).toBeNull();
  });

  it("takes any PR an open decision file names, a bot's included", () => {
    const named = new Map([["reddoorla/a#7", "2026-12-24-x.md"]]);
    expect(classify("reddoorla/A", pr({ byBot: true }), named)).toEqual({
      kind: "held",
      held: { by: "decision", file: "2026-12-24-x.md" },
    });
  });

  it("answers at once for a pasted blob on one line", () => {
    const start = performance.now();
    expect(holdLine("**".repeat(32_000))).toBeNull();
    expect(performance.now() - start).toBeLessThan(1_000);
  });

  it("cuts a long line and drops links' addresses", () => {
    expect(holdLine("Hold: see [the plan](https://x.y/z)")?.line).toBe("Hold: see the plan");
    expect(holdLine(`Hold: ${"a".repeat(400)}`)?.line).toHaveLength(160);
  });
});

describe("openDecisionPrs", () => {
  const file = (status: string, rest: string) =>
    `---\nstatus: ${status}\nasked: x\nfrom: https://github.com/reddoorla/a/pull/1\nrefs: [reddoorla/B#2]\n---\n${rest}`;
  it("names the PRs an open file is about, not those its text mentions", () => {
    expect(openDecisionPrs(file("open", "blocked behind reddoorla/c#3"))).toEqual([
      "reddoorla/a#1",
      "reddoorla/b#2",
    ]);
  });
  it("reads refs written one to a line", () => {
    expect(
      openDecisionPrs("---\nstatus: open\nrefs:\n  - reddoorla/a#1\n  - reddoorla/b#2\n---\n"),
    ).toEqual(["reddoorla/a#1", "reddoorla/b#2"]);
  });
  it("names none in a settled file, whatever its text says", () => {
    expect(openDecisionPrs(file("answered", "status: open"))).toEqual([]);
    expect(openDecisionPrs("no front matter reddoorla/a#1")).toEqual([]);
  });
});

describe("groupOf and sortRows", () => {
  const ok = {
    ci: { state: "green" as const },
    behindBy: 0,
    conflicts: false,
    draft: false,
    held: null,
    ruleBlocks: false,
  };
  it("is never ready while something comes before the merge", () => {
    const body = { by: "body" as const, line: "x" };
    expect(groupOf({ ...ok, held: { ...body, yours: true } })).toBe("ready");
    expect(groupOf({ ...ok, held: { ...body, yours: false } })).toBe("blocked");
    expect(groupOf({ ...ok, held: { by: "decision", file: "x.md" } })).toBe("blocked");
    expect(groupOf({ ...ok, ruleBlocks: true })).toBe("blocked");
    expect(groupOf({ ...ok, ruleBlocks: true, ci: { state: "running", waiting: ["x"] } })).toBe(
      "running",
    );
  });
  it("is ready only when green, current, free of conflicts and not a draft", () => {
    expect(groupOf(ok)).toBe("ready");
    expect(groupOf({ ...ok, behindBy: 1 })).toBe("blocked");
    expect(groupOf({ ...ok, behindBy: null })).toBe("blocked");
    expect(groupOf({ ...ok, conflicts: true })).toBe("blocked");
    expect(groupOf({ ...ok, conflicts: null })).toBe("running");
    expect(groupOf({ ...ok, draft: true })).toBe("blocked");
    expect(groupOf({ ...ok, ci: { state: "running", waiting: ["x"] } })).toBe("running");
    expect(groupOf({ ...ok, ci: { state: "running", waiting: ["x"] }, behindBy: 1 })).toBe(
      "blocked",
    );
    expect(groupOf({ ...ok, ci: { state: "red", failing: ["x"] } })).toBe("blocked");
    expect(groupOf({ ...ok, ci: { state: "none" } })).toBe("blocked");
    expect(groupOf({ ...ok, ci: { state: "unread", reason: "x" } })).toBe("blocked");
  });
  it("puts ready first, then running, then blocked, the longest wait first in each", () => {
    const row = (number: number, group: MergeRow["group"], openedAt: string) =>
      ({ number, group, openedAt, repo: "r" }) as MergeRow;
    const sorted = sortRows([
      row(1, "blocked", "2026-12-01T00:00:00Z"),
      row(2, "ready", "2026-12-20T00:00:00Z"),
      row(3, "running", "2026-12-02T00:00:00Z"),
      row(4, "ready", "2026-12-10T00:00:00Z"),
    ]);
    expect(sorted.map((r) => r.number)).toEqual([4, 2, 3, 1]);
  });
});

describe("previewUrl", () => {
  it("is built from the site Netlify's own checks or status name", () => {
    expect(previewUrl(140, [run("Header rules - alamo-anatomy", "success")], [])).toBe(
      "https://deploy-preview-140--alamo-anatomy.netlify.app",
    );
    expect(
      previewUrl(3, [], [{ context: "netlify/a-site/deploy-preview", state: "success" }]),
    ).toBe("https://deploy-preview-3--a-site.netlify.app");
    expect(previewUrl(3, [run("ci / ci", "success")], [])).toBeNull();
  });
});
