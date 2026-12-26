// P1-120 phase 2: the CLI face. Warn mode never fails a site's CI; fail mode
// is the per-site switch; `--init` writes what a site needs.
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  symlinkSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { load as parseYaml } from "js-yaml";
import { annotation, runContentCheckCommand } from "../../src/cli/commands/content-check.js";
import { FIRST_VERSION, contentCheckWorkflow } from "../../src/content-check/workflow.js";

const FIXTURES = resolve(import.meta.dirname, "../fixtures/content-check");
const temps: string[] = [];
afterEach(() => {
  for (const t of temps.splice(0)) rmSync(t, { recursive: true, force: true });
});
function copyOf(fixture: string): string {
  const dir = mkdtempSync(join(tmpdir(), "content-check-cmd-"));
  temps.push(dir);
  cpSync(join(FIXTURES, fixture), dir, { recursive: true });
  return dir;
}
const run = (cwd: string, extra: Record<string, unknown> = {}) =>
  runContentCheckCommand({ cwd, env: {}, version: "0.118.0", ...extra });

const PAGE = "src/routes/+page.svelte";
const addLine = (dir: string, line: string): void =>
  writeFileSync(join(dir, PAGE), `${readFileSync(join(dir, PAGE), "utf8")}\n${line}\n`);

describe("warn mode (every site, for now)", () => {
  it("with no baseline, reports every literal and still exits 0", async () => {
    const r = await run(copyOf("dirty"));
    expect(r.code).toBe(0);
    expect(r.output).toContain("content-check: 24 NEW hard-coded literal(s)");
    expect(r.output).toContain(`warning ${PAGE}:22 phone "tel:+15550100199"`);
  });

  it("after --init, reports nothing until a literal is added, then only that one", async () => {
    const dir = copyOf("dirty");
    expect((await run(dir, { init: true })).code).toBe(0);
    const quiet = await run(dir);
    expect(quiet.output).toContain("content-check: 0 NEW hard-coded literal(s); 24 in 1 file(s)");
    addLine(dir, `<a href="tel:+15550100777">Call the office</a>`);
    const r = await run(dir);
    expect(r.code).toBe(0);
    expect(r.output.split("\n").filter((l) => l.startsWith("warning "))).toEqual([
      `warning ${PAGE}:35 phone "tel:+15550100777"`,
      `warning ${PAGE}:35 copy "Call the office"`,
    ]);
  });

  it("names a file it could not parse, and still exits 0 (round 3)", async () => {
    const dir = copyOf("clean");
    mkdirSync(join(dir, "src/routes/broken"));
    writeFileSync(join(dir, "src/routes/broken/+page.svelte"), "<h1>{</h1>");
    const r = await run(dir);
    expect(r.code).toBe(0);
    expect(r.output).toMatch(
      /^note: not scanned, could not parse src\/routes\/broken\/\+page\.svelte/m,
    );
  });

  it("emits GitHub annotations only inside Actions", async () => {
    const dir = copyOf("dirty");
    const outside = await run(dir);
    expect(outside.output).not.toContain("::warning");
    const inside = await run(dir, { env: { GITHUB_ACTIONS: "true" } });
    expect(inside.output.split("\n").filter((l) => l.startsWith("::warning "))).toHaveLength(10);
  });

  it("says when the baseline holds literals the code no longer has", async () => {
    const dir = copyOf("dirty");
    await run(dir, { init: true });
    writeFileSync(join(dir, PAGE), "<p>{doc.intro}</p>\n");
    const r = await run(dir);
    expect(r.code).toBe(0);
    expect(r.output).toContain("24 baseline entries are no longer in the code");
  });
});

describe("fail mode (the per-site switch, off everywhere for now)", () => {
  it("exits 1 on a new literal, with error annotations", async () => {
    const dir = copyOf("dirty");
    await run(dir, { init: true });
    writeFileSync(join(dir, "content-check.json"), JSON.stringify({ mode: "fail" }));
    expect((await run(dir)).code).toBe(0);
    addLine(dir, `<h2>A brand new heading</h2>`);
    const r = await run(dir, { env: { GITHUB_ACTIONS: "true" } });
    expect(r.code).toBe(1);
    expect(r.output).toContain(`::error file=${PAGE},line=35,title=Hard-coded content (heading)::`);
  });

  it("--all lists every literal and never fails", async () => {
    const dir = copyOf("dirty");
    await run(dir, { init: true });
    writeFileSync(join(dir, "content-check.json"), JSON.stringify({ mode: "fail" }));
    const r = await run(dir, { all: true });
    expect(r.code).toBe(0);
    expect(r.output).toContain("content-check: 24 hard-coded literal(s), baseline ignored");
  });
});

describe("--init", () => {
  it("writes the workflow pinned to this version, a warn-mode config and the baseline", async () => {
    const dir = copyOf("clean");
    const r = await run(dir, { init: true });
    expect(r.output).toContain(
      "wrote .github/workflows/content-check.yml (pinned to @reddoorla/maintenance@0.118.0)",
    );
    expect(readFileSync(join(dir, ".github/workflows/content-check.yml"), "utf8")).toBe(
      contentCheckWorkflow("0.118.0"),
    );
    expect(JSON.parse(readFileSync(join(dir, "content-check.json"), "utf8")).mode).toBe("warn");
    // The clean page's baseline is empty: a new site starts clean.
    expect(JSON.parse(readFileSync(join(dir, "content-check.baseline.json"), "utf8"))).toEqual({
      version: 1,
      counts: {},
    });
  });

  it("keeps a site's existing settings", async () => {
    const dir = copyOf("clean");
    writeFileSync(
      join(dir, "content-check.json"),
      JSON.stringify({ mode: "fail", exempt: ["x/**"] }),
    );
    const r = await run(dir, { init: true });
    expect(r.output).toContain("kept content-check.json (mode: fail)");
    expect(JSON.parse(readFileSync(join(dir, "content-check.json"), "utf8")).exempt).toEqual([
      "x/**",
    ]);
  });

  it("re-run, keeps the baseline, so it absorbs no new literal (round 1)", async () => {
    const dir = copyOf("dirty");
    await run(dir, { init: true });
    addLine(dir, `<p>A brand new sentence</p>`);
    const again = await run(dir, { init: true, version: "0.119.0" });
    expect(again.output).toContain("kept content-check.baseline.json");
    expect(readFileSync(join(dir, ".github/workflows/content-check.yml"), "utf8")).toContain(
      "@reddoorla/maintenance@0.119.0",
    );
    expect((await run(dir)).output).toContain(`warning ${PAGE}:35 copy "A brand new sentence"`);
    // With --write-baseline as well, it does re-record.
    await run(dir, { init: true, writeBaseline: true });
    expect((await run(dir)).output).toContain("content-check: 0 NEW hard-coded literal(s)");
  });

  it("refuses to pin a release older than the command (round 1)", async () => {
    const dir = copyOf("clean");
    await expect(run(dir, { init: true, version: "0.117.2" })).rejects.toThrow(/no content-check/);
    await expect(run(dir, { init: true, version: "0.99.0" })).rejects.toThrow(/no content-check/);
    expect(existsSync(join(dir, ".github/workflows/content-check.yml"))).toBe(false);
    expect(contentCheckWorkflow("1.0.0")).toContain("@reddoorla/maintenance@1.0.0");
  });

  it("refuses to pin a version that is not a release", async () => {
    const dir = copyOf("clean");
    await expect(run(dir, { init: true, version: "unknown" })).rejects.toThrow(/cannot pin/);
    expect(existsSync(join(dir, ".github/workflows/content-check.yml"))).toBe(false);
  });
});

describe("FIRST_VERSION is the release that ships the command (round 2)", () => {
  it("is the next minor while the changeset is pending, and released once it is not", () => {
    const root = resolve(import.meta.dirname, "../..");
    const version = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version as string;
    const [major, minor] = version.split(".").map(Number);
    if (existsSync(join(root, ".changeset/p1-120-content-check.md"))) {
      // If another minor ships first, this goes red: move FIRST_VERSION on.
      expect(FIRST_VERSION).toBe(`${major}.${minor! + 1}.0`);
    } else {
      const [fMajor, fMinor] = FIRST_VERSION.split(".").map(Number);
      expect(fMajor! * 1000 + fMinor!).toBeLessThanOrEqual(major! * 1000 + minor!);
    }
  });
});

describe("the workflow", () => {
  const wf = contentCheckWorkflow("0.118.0");

  it("runs the pinned package's check, not the site's installed copy", () => {
    expect(wf).toContain(
      "run: npx --yes --package=@reddoorla/maintenance@0.118.0 -- reddoor-maint content-check",
    );
    expect(wf).not.toContain("pnpm install");
  });

  it("runs on pull requests and on pushes to main and staging, read-only", () => {
    // `edited` carries a changed base: a pull request retargeted to main is checked again (#2368).
    expect(wf).toContain(
      "  pull_request:\n    types: [opened, synchronize, reopened, edited]\n  push:\n    branches: [main, staging]\n",
    );
    expect(wf).toContain("permissions:\n  contents: read\n");
  });

  it("pins every action to a commit", () => {
    const uses = [...wf.matchAll(/uses: (\S+)/g)].map((m) => m[1]!);
    expect(uses.length).toBe(2);
    for (const u of uses) expect(u).toMatch(/@[0-9a-f]{40}$/);
  });
});

// #2232: the step that fetches the package, run by bash as Actions runs it, with an npx that
// fails the first `down` times it is called and a sleep that returns at once.
describe("the workflow when npm is down", () => {
  const steps = (
    parseYaml(contentCheckWorkflow("0.118.0")) as {
      jobs: Record<
        string,
        { steps: Array<{ id?: string; if?: string; run?: string; env?: unknown }> }
      >;
    }
  ).jobs["content-check"]!.steps;
  const script = steps.find((s) => s.id === "fetch")!.run!;

  it("the check runs only after a fetch that worked, and does not ask npm again", () => {
    const check = steps.at(-1)!;
    expect(check.if).toBe("steps.fetch.outputs.skipped != 'true'");
    expect(check.run).toMatch(/ reddoor-maint content-check$/);
    // npx asks the registry again even for a package it holds, and would hang there too.
    expect(check.env).toEqual({ npm_config_offline: "true" });
  });

  function fetchStep(o: {
    down: number;
    env?: Record<string, string>;
    config?: string;
    /** The files the privacy gate reads, unless a case leaves some out. */
    files?: string[];
    /** Symlinks to make, each to its target. */
    links?: Record<string, string>;
  }) {
    const dir = mkdtempSync(join(tmpdir(), "content-check-fetch-"));
    temps.push(dir);
    const bin = join(dir, "bin");
    mkdirSync(bin);
    const calls = join(dir, "calls");
    writeFileSync(calls, "");
    writeFileSync(
      join(bin, "npx"),
      `#!/bin/bash\necho "$*" >> "${calls}"\n[ "$(wc -l < "${calls}")" -gt ${o.down} ]\n`,
      { mode: 0o755 },
    );
    const waits = join(dir, "waits");
    writeFileSync(join(bin, "sleep"), `#!/bin/bash\necho "$1" >> "${waits}"\n`, { mode: 0o755 });
    // Records the limit it was given, and runs the command without it.
    const limits = join(dir, "limits");
    writeFileSync(
      join(bin, "timeout"),
      `#!/bin/bash\necho "$1 $2 $3" >> "${limits}"\nshift 3\nexec "$@"\n`,
      { mode: 0o755 },
    );
    for (const f of o.files ?? GATE_FILES) {
      mkdirSync(join(dir, f, ".."), { recursive: true });
      writeFileSync(join(dir, f), "");
    }
    for (const [link, target] of Object.entries(o.links ?? {})) {
      mkdirSync(join(dir, link, ".."), { recursive: true });
      symlinkSync(target, join(dir, link));
    }
    if (o.config !== undefined) writeFileSync(join(dir, "content-check.json"), o.config);
    const out = join(dir, "output");
    writeFileSync(out, "");
    const r = spawnSync("bash", ["-e", "-c", script], {
      cwd: dir,
      encoding: "utf8",
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        GITHUB_OUTPUT: out,
        GITHUB_BASE_REF: "",
        GITHUB_HEAD_REF: "",
        ...o.env,
      },
    });
    return {
      code: r.status,
      stdout: r.stdout,
      tries: readFileSync(calls, "utf8").trim().split("\n").length,
      asked: readFileSync(calls, "utf8").split("\n")[0],
      limits: readFileSync(limits, "utf8").trim().split("\n"),
      waits: existsSync(waits) ? readFileSync(waits, "utf8").trim().split("\n") : [],
      skipped: readFileSync(out, "utf8").includes("skipped=true"),
    };
  }
  const GATE_FILES = [
    "src/lib/site-config.json",
    "src/routes/[[preview=preview]]/privacy/+page.svelte",
  ];
  const INTO_MAIN = { GITHUB_BASE_REF: "main", GITHUB_HEAD_REF: "staging" };
  const WARN = JSON.stringify({ mode: "warn" });
  const FAIL = JSON.stringify({ mode: "fail" }, null, 2);

  it("npm up: one try, and the check runs", () => {
    expect(fetchStep({ down: 0, config: WARN })).toMatchObject({
      code: 0,
      tries: 1,
      skipped: false,
      // The version that is pinned, not the latest.
      asked: "--yes --package=@reddoorla/maintenance@0.118.0 -- reddoor-maint --version",
    });
  });

  // A registry that accepts and never answers holds npm for 15 minutes a try, past the
  // job's 10: the job would be cancelled, which is not green.
  it("gives each try two minutes, and waits between them", () => {
    const r = fetchStep({ down: 99, config: WARN });
    expect(r.limits).toEqual(Array(3).fill("-k 5 120"));
    expect(r.waits.slice(0, 2)).toEqual(["10", "30"]);
  });

  it("two failures, then an answer: the check runs", () => {
    expect(fetchStep({ down: 2, config: WARN })).toMatchObject({
      code: 0,
      tries: 3,
      skipped: false,
    });
  });

  it.each([
    ["a push", {}, WARN],
    ["no settings file", {}, undefined],
    ["a pull request into staging", { GITHUB_BASE_REF: "staging", GITHUB_HEAD_REF: "fix/x" }, WARN],
    ["Renovate into main", { GITHUB_BASE_REF: "main", GITHUB_HEAD_REF: "renovate/vite-8.x" }, WARN],
    ["a word that only holds fail", {}, JSON.stringify({ mode: "failsafe", ignore: ["fail"] })],
  ])("npm down in warn mode, %s: green, with a warning, and no check", (_l, env, config) => {
    const r = fetchStep({ down: 99, env, ...(config === undefined ? {} : { config }) });
    expect(r).toMatchObject({ code: 0, tries: 3, skipped: true });
    expect(r.stdout).toContain("::warning title=content-check did not run::");
  });

  it.each(GATE_FILES)(
    "npm down into main on a site without %s, which has no gate: green",
    (gone) => {
      const files = GATE_FILES.filter((f) => f !== gone);
      expect(fetchStep({ down: 99, env: INTO_MAIN, config: WARN, files })).toMatchObject({
        code: 0,
        skipped: true,
      });
    },
  );

  it("npm down into main: a page that resets its layout, behind a linked folder, is gated", () => {
    const files = ["src/lib/site-config.json", "app/legal/+page@.svelte"];
    const links = { "src/routes/privacy": "../../app/legal" };
    const r = fetchStep({ down: 99, env: INTO_MAIN, config: WARN, files, links });
    expect(r).toMatchObject({ code: 1, skipped: false });
  });

  it.each([
    ["fail mode", {}, FAIL],
    ["fail mode in another case and padded", {}, '{ "mode" : " Fail " }'],
    ["fail mode across two lines, with a stray comma", {}, '{\n"mode":\n"fail",\n}'],
    ["fail mode with its quotes missing", {}, "{mode: fail}"],
    ["fail mode in single quotes", {}, "{'mode': 'fail'}"],
    ["a branch only named like Renovate's", { ...INTO_MAIN, GITHUB_HEAD_REF: "renovated" }, WARN],
    ["a pull request into main, which the privacy gate reads", INTO_MAIN, WARN],
  ])("npm down where the check can block (%s): red", (_l, env, config) => {
    const r = fetchStep({ down: 99, env, config });
    expect(r).toMatchObject({ code: 1, tries: 3, skipped: false });
    expect(r.stdout).toContain("::error title=content-check did not run::");
  });
});

describe("a broken settings or baseline file", () => {
  const ACTIONS = { env: { GITHUB_ACTIONS: "true" } };
  const broken = (config: unknown, baseline?: string): string => {
    const dir = copyOf("clean");
    if (config !== undefined) {
      writeFileSync(
        join(dir, "content-check.json"),
        typeof config === "string" ? config : JSON.stringify(config),
      );
    }
    if (baseline !== undefined) writeFileSync(join(dir, "content-check.baseline.json"), baseline);
    return dir;
  };

  // #2232: a warn-mode site's CI never goes red over the literal scan.
  it.each([
    ["a mode it does not know", { mode: "Warn" }, undefined],
    [
      "a stray comma in a file that says fail elsewhere",
      '{ "mode": "warn", "note": "fail", }',
      undefined,
    ],
    ["a file that is not JSON", "{", undefined],
    ["an unknown key", { mdoe: "warn" }, undefined],
    [
      "a baseline count of 0",
      { mode: "warn" },
      JSON.stringify({ version: 1, counts: { "src/a.svelte": { "copy\tHi": 0 } } }),
    ],
  ])("in Actions, %s is an error annotation and exit 0", async (_l, config, baseline) => {
    const r = await run(broken(config, baseline), ACTIONS);
    expect(r.code).toBe(0);
    expect(r.output).toMatch(/^::error title=content-check did not run::content-check\./);
  });

  it.each([
    ["an unknown key beside fail", { mode: "fail", mdoe: 1 }, undefined],
    ["fail in another case", { mode: " Fail " }, undefined],
    ["a broken baseline", { mode: "fail" }, "{"],
    ["a stray comma", '{ "mode": "fail", }', undefined],
    ["missing quotes", '{ "mode": fail, "x": {mode: 1} }', undefined],
    ["single quotes", "{ 'mode': 'fail' }", undefined],
    ["a comment", '{ // strict\n "mode": "fail" }', undefined],
    ["a byte-order mark and an unknown key", '\uFEFF{"mode":"fail","mdoe":1}', undefined],
  ])("a site that asked for fail mode still gets exit 2: %s", async (_l, config, baseline) => {
    await expect(run(broken(config, baseline), ACTIONS)).rejects.toMatchObject({ exitCode: 2 });
  });

  it("in Actions, anything else that goes wrong is still an error", async () => {
    const dir = broken({ mode: "warn" });
    let reads = 0;
    const env = {
      ...ACTIONS.env,
      get GITHUB_BASE_REF(): string {
        if (reads++ === 0) throw new Error("a bug, not a settings file");
        return "";
      },
    };
    mkdirSync(join(dir, "src/lib"), { recursive: true });
    writeFileSync(join(dir, "src/lib/site-config.json"), "{}");
    await expect(runContentCheckCommand({ cwd: dir, env })).rejects.toThrow(
      "a bug, not a settings file",
    );
  });

  it("escapes a line break in what it could not read", async () => {
    const r = await run(broken({ "a\nb": 1 }), ACTIONS);
    expect(r.output.split("\n")[0]).toContain('unknown key "a%0Ab"');
  });

  it.each(["init", "writeBaseline", "all"])("--%s still gets exit 2 in Actions", async (flag) => {
    await expect(run(broken("{"), { ...ACTIONS, [flag]: true })).rejects.toMatchObject({
      exitCode: 2,
    });
  });

  it("the privacy gate still fails a pull request into main", async () => {
    const dir = broken({ mode: "Warn" });
    mkdirSync(join(dir, "src/routes/privacy"), { recursive: true });
    writeFileSync(join(dir, "src/routes/privacy/+page.svelte"), "<h1>{title}</h1>");
    mkdirSync(join(dir, "src/lib"), { recursive: true });
    writeFileSync(join(dir, "src/lib/site-config.json"), "{}");
    const env = { GITHUB_ACTIONS: "true", GITHUB_BASE_REF: "main", GITHUB_HEAD_REF: "staging" };
    const r = await run(dir, { env });
    expect(r.code).toBe(1);
    expect(r.output).toContain("title=Privacy policy placeholders");
    expect(r.output).not.toContain("still passes");
    writeFileSync(join(dir, "src/lib/site-config.json"), "{");
    await expect(run(dir, { env })).rejects.toMatchObject({ exitCode: 2 });
  });

  it("fails with exit code 2 instead of guessing", async () => {
    const dir = copyOf("clean");
    writeFileSync(join(dir, "content-check.baseline.json"), "{");
    await expect(run(dir)).rejects.toMatchObject({ exitCode: 2 });
  });
});

describe("annotations", () => {
  it("escapes the characters GitHub's command syntax reserves", () => {
    expect(
      annotation(
        { file: "src/a,b:c.svelte", line: 3, kind: "copy", text: "50% off\nnow" },
        "warning",
      ),
    ).toBe(
      `::warning file=src/a%2Cb%3Ac.svelte,line=3,title=Hard-coded content (copy)::"50%25 off%0Anow" is written in code, so an editor cannot change it. Read it from a Prismic field (a code fallback behind the field is fine), or exempt it in content-check.json.`,
    );
  });
});

describe("review round 6", () => {
  it("names an exempt entry that matches no file, and still exits 0", async () => {
    const dir = copyOf("dirty");
    writeFileSync(
      join(dir, "content-check.json"),
      JSON.stringify({ exempt: ["src/routes/promo/**"] }),
    );
    const r = await run(dir);
    expect(r.code).toBe(0);
    expect(r.output).toContain(
      'note: exempt entry "src/routes/promo/**" in content-check.json matches no file',
    );
  });

  it("cuts a quoted literal at 120 characters", () => {
    const text = "a".repeat(130);
    const line = annotation({ file: "f.svelte", line: 1, kind: "copy", text }, "warning");
    expect(line).toContain(`"${"a".repeat(117)}…"`);
    expect(line).not.toContain("a".repeat(118));
  });
});
