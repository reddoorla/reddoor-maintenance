import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import {
  formatResult,
  prepare,
  refereeArgsPath,
  resultPath,
  runsPath,
  truthPath,
  type Task,
} from "../../scripts/model-bakeoff/bakeoff.mjs";
import * as figmaInventory from "../../scripts/model-bakeoff/tasks/figma-inventory.mjs";
import * as pnpmUpdate from "../../scripts/model-bakeoff/tasks/pnpm-update.mjs";
import * as exploreQuestions from "../../scripts/model-bakeoff/tasks/explore-questions.mjs";
import * as refuteClaims from "../../scripts/model-bakeoff/tasks/refute-claims.mjs";
import * as refuteRepo from "../../scripts/model-bakeoff/tasks/refute-repo.mjs";
import * as seededReview from "../../scripts/model-bakeoff/tasks/seeded-review.mjs";
import * as t4PlanTask from "../../scripts/model-bakeoff/tasks/t4-plan-task.mjs";
import * as t5Census from "../../scripts/model-bakeoff/tasks/t5-census.mjs";

// Typecheck is the test here: each task's hooks must fit the harness's Task type.
const TASKS: Task[] = [
  exploreQuestions,
  figmaInventory,
  pnpmUpdate,
  refuteClaims,
  refuteRepo,
  seededReview,
  t4PlanTask,
  t5Census,
];

const base = mkdtempSync(join(tmpdir(), "bakeoff-prepare-test-"));
// prepare freezes each run's input read-only, which stops a non-root rm (CI) inside it.
function writable(dir: string) {
  chmodSync(dir, 0o755);
  for (const e of readdirSync(dir, { withFileTypes: true }))
    if (e.isDirectory()) writable(join(dir, e.name));
}
afterAll(() => {
  writable(base);
  rmSync(base, { recursive: true, force: true });
});
const src = join(base, "src");
mkdirSync(join(src, "docs"), { recursive: true });
writeFileSync(join(src, "docs", "a.txt"), "a\n");

let n = 0;
const fresh = () => join(base, `run-${++n}`);
const quiet = () => vi.spyOn(console, "log").mockImplementation(() => {});

// A task with one source file, one arm and a computed truth; `over` replaces any of it.
function fake(over: Partial<Task> = {}): Task {
  return {
    id: "fake",
    title: "fake",
    row: 0,
    sources: [{ from: "docs", match: /\.txt$/, to: "docs" }],
    collections: [],
    schema: {},
    prompt: (d) => `read ${d}`,
    goldAddendum: "",
    arms: [{ id: "haiku-low-1", model: "haiku", effort: "low" }],
    gold: { id: "gold", model: "opus", effort: "high" },
    truth: () => ({ ok: true }),
    ...over,
  };
}

describe("prepare", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("covers every task module", () => {
    expect(TASKS.map((t) => t.id).sort()).toEqual([
      "explore-questions",
      "figma-inventory",
      "pnpm-update",
      "refute-claims",
      "refute-repo",
      "seeded-review",
      "t4-plan-task",
      "t5-census",
    ]);
  });

  it("runs setup before the input is frozen and listed, with root only when --root is given", async () => {
    quiet();
    const calls: { input: string; work: string; ids: string[]; root?: string }[] = [];
    const setup: Task["setup"] = (o) => {
      calls.push(o);
      mkdirSync(o.input, { recursive: true });
      writeFileSync(join(o.input, "plan.md"), "plan\n");
    };
    const out = fresh();
    await prepare({ out, root: src }, fake({ setup }));
    expect(calls).toEqual([
      {
        input: join(out, "input"),
        work: join(out, "work"),
        ids: ["gold", "haiku-low-1"],
        root: src,
      },
    ]);
    const listed = JSON.parse(readFileSync(join(out, "manifest.json"), "utf8"));
    expect(Object.keys(listed)).toEqual([".", "docs", "docs/a.txt", "plan.md"]);
    expect((statSync(join(out, "input", "plan.md")).mode & 0o777).toString(8)).toBe("444");
    expect(JSON.parse(readFileSync(truthPath(out), "utf8"))).toEqual({ ok: true });

    // Without --root the sources come from this repository, and setup gets no root.
    const noRoot = fake({ setup, sources: [] });
    await prepare({ out: fresh() }, noRoot);
    expect(calls[1]!.root).toBeUndefined();
  });

  // #1492: arms are told the run's input and work dirs, so `cat <run>/*.json` or a Grep over
  // the run must not reach the answer key.
  it("writes the truth beside the run directory, never inside it", async () => {
    quiet();
    const out = fresh();
    await prepare({ out, root: src }, fake());
    expect(truthPath(out)).toBe(`${out}.truth.json`);
    expect(JSON.parse(readFileSync(truthPath(out), "utf8"))).toEqual({ ok: true });
    const inside = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory() ? inside(join(dir, e.name)) : [e.name],
      );
    expect(inside(out).filter((f) => /truth/.test(f))).toEqual([]);
  });

  it("refuses an --out whose truth file is already there, and leaves it alone", async () => {
    const out = fresh();
    writeFileSync(truthPath(out), "{}\n");
    await expect(prepare({ out, root: src }, fake())).rejects.toThrow(
      `${truthPath(out)} exists; pick a fresh --out`,
    );
    expect(existsSync(out)).toBe(false);
    expect(readFileSync(truthPath(out), "utf8")).toBe("{}\n");
  });

  // A stale <run>.runs.json from a deleted run would be merged into the new one (#1540).
  it("refuses an --out that a runs, referee-args or result file already sits beside", async () => {
    for (const path of [runsPath, refereeArgsPath, resultPath]) {
      const out = fresh();
      writeFileSync(path(out), "{}\n");
      await expect(prepare({ out, root: src }, fake())).rejects.toThrow(
        `${path(out)} exists; pick a fresh --out`,
      );
      expect(existsSync(out)).toBe(false);
    }
  });

  it("removes the truth it wrote when a later step fails", async () => {
    quiet();
    const out = fresh();
    // workflow-args.json is written after the truth; a directory in its place makes that throw.
    const setup = (o: { input: string }) => {
      mkdirSync(join(o.input, "..", "workflow-args.json"));
    };
    await expect(prepare({ out, root: src }, fake({ setup }))).rejects.toThrow(/EISDIR/);
    expect(existsSync(out)).toBe(false);
    expect(existsSync(truthPath(out))).toBe(false);
  });

  it("refuses a task with observe and no truth before building anything", async () => {
    const out = fresh();
    const { truth: _, ...rest } = fake({ observe: () => null });
    await expect(prepare({ out, root: src }, rest)).rejects.toThrow(
      "fake: a task with observe() needs a truth; the gold cannot be the reference",
    );
    expect(existsSync(out)).toBe(false);
  });

  // A task whose agents write and run code has no sandbox (#1501): the caller must say so.
  it("refuses a writing task without --unsandboxed, before building anything", async () => {
    const out = fresh();
    await expect(prepare({ out, root: src }, fake({ writes: true }))).rejects.toThrow(
      "fake: its agents write and run code with no sandbox (#1501); pass --unsandboxed to accept that",
    );
    expect(existsSync(out)).toBe(false);
  });

  it("records an accepted unsandboxed run in its args, and only for a writing task", async () => {
    quiet();
    const out = fresh();
    await prepare({ out, root: src, unsandboxed: true }, fake({ writes: true }));
    expect(JSON.parse(readFileSync(join(out, "workflow-args.json"), "utf8")).unsandboxed).toBe(
      true,
    );
    const plain = fresh();
    await prepare({ out: plain, root: src, unsandboxed: true }, fake());
    expect(JSON.parse(readFileSync(join(plain, "workflow-args.json"), "utf8")).unsandboxed).toBe(
      undefined,
    );
  });

  it("says in the result that a run was unsandboxed", () => {
    const r = { reference: "script truth", disagreements: 0, unruled: 0, arms: [], problems: [] };
    expect(formatResult({ ...r, unsandboxed: true })).toContain("Ran unsandboxed (#1501)");
    expect(formatResult(r)).not.toContain("unsandboxed");
  });

  it("marks t4-plan-task as a writing task", () => {
    expect(t4PlanTask.writes).toBe(true);
  });

  it("leaves no run dir when setup throws, so the same --out works again", async () => {
    quiet();
    const out = fresh();
    const setup = () => {
      throw new Error("setup failed");
    };
    await expect(prepare({ out, root: src }, fake({ setup }))).rejects.toThrow("setup failed");
    expect(existsSync(out)).toBe(false);
    await prepare({ out, root: src }, fake());
    expect(existsSync(join(out, "workflow-args.json"))).toBe(true);
  });

  it("refuses a dangling symlink at --out and leaves it alone", async () => {
    const out = fresh();
    symlinkSync(join(base, "nowhere"), out);
    await expect(prepare({ out, root: src }, fake())).rejects.toThrow(
      `${out} exists; pick a fresh --out`,
    );
    expect(lstatSync(out).isSymbolicLink()).toBe(true);
  });

  it("removes the parents of --out it created when a step fails", async () => {
    quiet();
    const top = fresh();
    const truth = () => {
      throw new Error("truth failed");
    };
    await expect(
      prepare({ out: join(top, "a", "run"), root: src }, fake({ truth })),
    ).rejects.toThrow("truth failed");
    expect(existsSync(top)).toBe(false);
  });

  it("reports the step's own error when its cleanup also fails", async () => {
    quiet();
    const out = fresh();
    // A dangling link in the input makes the cleanup's statSync throw.
    const setup = (o: { input: string }) => {
      symlinkSync(join(base, "nowhere"), join(o.input, "dangling"));
      throw new Error("setup failed");
    };
    await expect(prepare({ out, root: src }, fake({ setup }))).rejects.toThrow("setup failed");
    expect(existsSync(out)).toBe(false);
  });

  it("leaves no run dir when truth throws after the input is frozen", async () => {
    quiet();
    const out = fresh();
    const truth = () => {
      throw new Error("truth failed");
    };
    await expect(prepare({ out, root: src }, fake({ truth }))).rejects.toThrow("truth failed");
    expect(existsSync(out)).toBe(false);
  });
});

describe("the prepare command's --unsandboxed flag (#1796)", () => {
  const CLI = fileURLToPath(new URL("../../scripts/model-bakeoff/bakeoff.mjs", import.meta.url));
  // The command's stderr for a run that stops: a writing task with no root to build from.
  const cli = (args: string[]) => {
    try {
      execFileSync(process.execPath, [CLI, ...args], { encoding: "utf8", stdio: "pipe" });
      return "";
    } catch (e) {
      return String((e as { stderr: string }).stderr);
    }
  };

  it("parses --unsandboxed, and refuses a writing task without it", () => {
    const dir = mkdtempSync(join(tmpdir(), "prepare-cli-"));
    try {
      expect(cli(["prepare", "--task", "t4-plan-task", "--out", join(dir, "a")])).toContain(
        "pass --unsandboxed",
      );
      const flagged = cli([
        "prepare",
        "--task",
        "t4-plan-task",
        "--out",
        join(dir, "b"),
        "--unsandboxed",
      ]);
      expect(flagged).not.toContain("Unknown option");
      expect(flagged).toContain("needs --root");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
