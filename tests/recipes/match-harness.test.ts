import { describe, it, expect, beforeAll } from "vitest";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { resolve, dirname, join } from "node:path";
import {
  matchHarness,
  planBlockWrite,
  MATCH_HARNESS_INSTALLED_PATHS,
  GITIGNORE_END_MARKER,
  PRETTIERIGNORE_END_MARKER,
  CLAUDE_MD_END_MARKER,
} from "../../src/recipes/match-harness/index.js";
import {
  MATCH_HARNESS_FILES,
  GITIGNORE_MARKER,
  GITIGNORE_BLOCK,
  PRETTIERIGNORE_MARKER,
  PRETTIERIGNORE_BLOCK,
  CLAUDE_MD_MARKER,
  CLAUDE_MD_BLOCK,
  GATE_SH_TEMPLATE,
  LEDGER_MD_TEMPLATE,
  MATCH_HARNESS_PREVIOUS,
  UNGUARDED_TWIN_TELL,
} from "../../src/recipes/match-harness/template.js";
import { defaultSpawn, type SpawnFn, type SpawnOptions } from "../../src/audits/util/spawn.js";
import { PRETTIER_FLAG_NOTE } from "../../src/recipes/_prettier.js";
import { CLAUDE_MD_BLOCK_0_95_1 } from "../../src/recipes/match-harness/previous.js";
import { copyFixtureToTmp } from "./_helpers/site-tmpdir.js";

const here = dirname(fileURLToPath(import.meta.url));
const pristine = resolve(here, "../fixtures/pristine-starter");
const noopSpawn: SpawnFn = async () => ({ code: 0, stdout: "", stderr: "" });

/** Write a file into the site and commit it, so the recipe's clean-tree check
 *  sees the pre-existing state as the site's own committed content rather than
 *  a dirty checkout. */
async function seed(cwd: string, rel: string, content: string): Promise<void> {
  await mkdir(dirname(join(cwd, rel)), { recursive: true });
  await writeFile(join(cwd, rel), content, "utf-8");
  execFileSync("git", ["add", "-A"], { cwd, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", `seed ${rel}`], { cwd, stdio: "ignore" });
}

const read = (cwd: string, rel: string) => readFile(join(cwd, rel), "utf-8");
const occurrences = (haystack: string, needle: string) => haystack.split(needle).length - 1;
const exists = (cwd: string, rel: string) =>
  stat(join(cwd, rel)).then(
    () => true,
    () => false,
  );

const run = promisify(execFile);

/** THIS repo's prettier, standing in for a site's own. */
const prettierBin = resolve(here, "../../node_modules/.bin/prettier");

/** A spawn that runs a REAL prettier over exactly the paths the recipe passes,
 *  in the site, so the site's `.prettierrc.json` AND its `.prettierignore` both
 *  apply. The recording doubles prove which paths are handed over; this one
 *  proves what a formatter does to them. */
const realPrettierSpawn: SpawnFn = async (_cmd, args, opts) => {
  const paths = args.filter((a) => !a.startsWith("-") && a !== "exec" && a !== "prettier");
  try {
    const { stdout, stderr } = await run(prettierBin, ["--write", ...paths], { cwd: opts?.cwd });
    return { code: 0, stdout, stderr };
  } catch (e) {
    const err = e as { code?: number; stdout?: string; stderr?: string };
    return {
      code: typeof err.code === "number" ? err.code : 1,
      stdout: err.stdout ?? "",
      stderr: err.stderr ?? "",
    };
  }
};

/** A site whose prettier disagrees with the templates in every way that bites:
 *  tabs, single quotes, no trailing comma. Measured 2026-09-09 across the 19
 *  clones in ~/Documents/GitHub that carry a prettier config: `erp-industrial`,
 *  `gallerysonder` and `welcome-to-the-flower-court` ship exactly this shape,
 *  `beachfront-dentistry` and `1836dig` ship prettier's bare defaults
 *  (printWidth 80), and the remaining 14 set printWidth 100 — which happens to
 *  match the templates and would hide this entirely. The site is left prettier-clean under its OWN config before the
 *  install, so a later `prettier --check .` failure can only be what the recipe
 *  wrote. */
function foreignPrettierSite(): Promise<string> {
  return copyFixtureToTmp(pristine, async (dir) => {
    await writeFile(
      join(dir, ".prettierrc.json"),
      JSON.stringify(
        {
          plugins: [fileURLToPath(import.meta.resolve("prettier-plugin-svelte"))],
          overrides: [{ files: "*.svelte", options: { parser: "svelte" } }],
          useTabs: true,
          singleQuote: true,
          trailingComma: "none",
          printWidth: 100,
        },
        null,
        2,
      ) + "\n",
      "utf-8",
    );
    await run(prettierBin, ["--write", "."], { cwd: dir });
  });
}

const owned = (o: "recipe" | "site") => MATCH_HARNESS_FILES.filter((f) => f.owner === o);

/** A skill directory whose page-diff answers `--version` AND writes a report.
 *
 *  Two preflights depend on it. gate.sh compares `page-diff --version` field 4
 *  against the harness's REPORT_SCHEMA before anything runs, so without the
 *  version line every gate.sh case below exits 2 for the wrong reason. And
 *  gate.sh no longer trusts page-diff's EXIT STATUS as evidence that a page was
 *  measured — it calls `harness.mjs --check-run`, which demands a real
 *  report.json that is fresh, countable, and covers the matrix it was asked
 *  for. A stub that only printed a version made every page NOT MEASURED.
 *
 *  So the stub produces the artefact a working run produces, which is the point:
 *  the green now requires evidence rather than the absence of an error. `mode`
 *  picks what the run "found" — every region passing, or one failing at the
 *  widest viewport. */
async function stubSkill(mode: "pass" | "fail" = "pass"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "match-skill-"));
  const body = String.raw`#!/usr/bin/env node
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
if (process.argv.includes("--version")) {
  console.log("page-diff 0.0.0 report-schema 1");
  process.exit(0);
}
const arg = (f) => {
  const i = process.argv.indexOf(f);
  return i === -1 ? undefined : process.argv[i + 1];
};
const out = arg("--out");
const viewports = (arg("--viewports") ?? "").split(",").filter(Boolean).map(Number);
const sections = (arg("--sections") ?? "").split(",").filter(Boolean);
const labels = ["top", ...sections];
const FAIL = MODE === "fail";
const regions = viewports.flatMap((viewport) =>
  labels.map((label) => {
    const bad = FAIL && viewport === viewports[0] && label === "top";
    return {
      viewport,
      label,
      mismatchFraction: bad ? 0.5 : 0.001,
      heightDeltaFraction: 0,
      pass: !bad,
    };
  }),
);
mkdirSync(out, { recursive: true });
writeFileSync(
  join(out, "report.json"),
  JSON.stringify({
    meta: {
      schemaVersion: 1,
      // page-diff writes this AFTER the browser closes, so it is an artefact of
      // the run. checkRun compares it against the timestamp gate.sh took before
      // invoking us, which is how a previous round's leftover report is caught.
      generatedAt: new Date().toISOString(),
      threshold: Number(arg("--threshold")),
      viewports,
      sections,
      mask: [],
      neutralizeMedia: false,
      maskPhotos: false,
      truncated: false,
    },
    overallPass: regions.every((r) => r.pass),
    regions,
  }),
);
process.exit(regions.every((r) => r.pass) ? 0 : 1);
`;
  await writeFile(
    join(dir, "page-diff.mjs"),
    body.replace('const FAIL = MODE === "fail";', `const FAIL = ${mode === "fail"};`),
    "utf-8",
  );
  await chmod(join(dir, "page-diff.mjs"), 0o755);
  return dir;
}

/** The body of a stub page-diff.mjs. It answers gate.sh's schema preflight
 *  (`--version`, field 4) exactly as stubSkill does — without that every case
 *  below would refuse for the wrong reason, before the run under test — and
 *  then behaves per STUB_PD_MODE: a completed run whose regions all pass
 *  (`ok`), a completed run with one region failing (`fail` — a LEGITIMATE
 *  failing round, exit 1), a run that dies before it writes anything
 *  (`crash`), a report covering only the first viewport (`narrow`), one that
 *  SAYS it covered the matrix and produced regions at the first viewport only
 *  (`onevw`), one region short of what its anchors declare (`dropped`), a
 *  complete report dated 2020 (`past`), and a photo-masked diagnostic
 *  (`photos`).
 *  `crash` dies AFTER the --version banner on purpose — the preflight passes,
 *  so only the per-run evidence check can catch it, the same trick STUB_CENSUS
 *  uses. */
const STUB_PAGE_DIFF = String.raw`
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const arg = (f) => {
  const i = process.argv.indexOf(f);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
if (process.argv.includes("--version")) {
  console.log("page-diff 0.0.0 report-schema 1");
  process.exit(0);
}
// The usage line, as the real page-diff prints it when --ref is missing.
// gate.sh reads it to learn whether this page-diff takes --scroll-page-time;
// STUB_PD_OLD stands in for a page-diff from before claude-skills#30.
if (!arg("--ref")) {
  console.error(
    process.env.STUB_PD_OLD
      ? "usage: page-diff --ref <url> --cand <url> [--viewports 1440,390] [--out ./out]"
      : "usage: page-diff --ref <url> --cand <url> [--viewports 1440,390] [--scroll-page-time 0] [--scroll-steps 80] [--out ./out]",
  );
  process.exit(2);
}
const mode = process.env.STUB_PD_MODE ?? "ok";
if (mode === "crash") throw new Error("page.goto: net::ERR_CONNECTION_REFUSED");
// An old page-diff drops the flag silently, so its report says 0.
const spt = process.env.STUB_PD_OLD ? 0 : Number(arg("--scroll-page-time") ?? 0);

const out = arg("--out") ?? "./out";
const rawVw = arg("--viewports") ?? "";
const rawSec = arg("--sections") ?? "";
const viewports = rawVw ? rawVw.split(",").map(Number) : [];
const sections = rawSec ? rawSec.split(",").map((s) => s.trim()) : [];
// narrow: the run only got round to the first viewport, so its report is
// internally consistent and still covers less than the matrix asked for.
const vws = mode === "narrow" ? viewports.slice(0, 1) : viewports;
const regions = [];
for (const vw of vws)
  for (const label of ["top", ...sections])
    regions.push({
      viewport: vw,
      label,
      mismatchFraction: 0.01,
      heightDeltaFraction: 0,
      pass: true,
    });
if (mode === "fail" && regions.length) {
  regions[0].pass = false;
  regions[0].mismatchFraction = 0.5;
}
// onevw: meta says the whole matrix, the regions only reach the first viewport.
const kept =
  mode === "onevw" ? regions.filter((r) => r.viewport === vws[0]) : regions.slice();
// dropped: an anchor resolved on the reference and produced no region — 4 of
// the corpus's own reports have exactly this shape.
if (mode === "dropped") kept.pop();
const overallPass = kept.every((r) => r.pass);
mkdirSync(out, { recursive: true });
writeFileSync(
  join(out, "report.json"),
  JSON.stringify({
    meta: {
      schemaVersion: 1,
      generatedAt:
        mode === "past" ? "2020-01-01T00:00:00.000Z" : new Date().toISOString(),
      viewports: vws,
      threshold: Number(arg("--threshold") ?? 0.1),
      maxHeightDelta: 0.05,
      sections,
      mask: [],
      masked: [],
      neutralizeMedia: false,
      maskPhotos: mode === "photos",
      truncated: false,
      scrollPageTimeMs: spt,
      scrollSteps: spt > 0 ? Number(arg("--scroll-steps")) : null,
    },
    overallPass,
    regions: kept,
  }),
);
console.log(
  "page-diff — " + (overallPass ? "PASS" : "FAIL") + "  (threshold=" + (arg("--threshold") ?? 0.1) +
    (spt > 0 ? ", scroll-page-time=" + spt + "ms x " + arg("--scroll-steps") + " steps" : "") + ")",
);
process.exit(overallPass ? 0 : 1);
`;

/** A skill directory holding only that stub. */
async function stubPageDiff(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "match-pd-"));
  await writeFile(join(dir, "page-diff.mjs"), STUB_PAGE_DIFF, "utf-8");
  await chmod(join(dir, "page-diff.mjs"), 0o755);
  return dir;
}

/** The body of a stub style-census.mjs. It answers census.sh's usage-banner
 *  preflight, then writes whatever STUB_CENSUS_MODE asks for: a completed
 *  census (`clean` / `dirty`), one that dies the way a closed dev server does
 *  (`crash`), one over two pages that rendered no text at all (`blank`), one
 *  whose --vw never took (`novw`), or one whose counts line and whose printed
 *  rows disagree — the drift GUARD 2c exists for (`drift`, `ambdrift`) and the
 *  legitimate truncation it must NOT mistake for drift (`truncated`).
 *  `crash` dies AFTER the banner on purpose — the preflight passes, so only the
 *  per-run evidence check can catch it. String.raw so the `\n`s reach the file
 *  as source, not as newlines in this one. */
const STUB_CENSUS = String.raw`
const arg = (f) => {
  const i = process.argv.indexOf(f);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
if (!arg("--ref") || !arg("--cand")) {
  console.error("usage: node style-census.mjs --ref <url> --cand <url> [--vw 1440]");
  process.exit(2);
}
const mode = process.env.STUB_CENSUS_MODE ?? "clean";
if (mode === "crash") throw new Error("page.goto: net::ERR_CONNECTION_REFUSED");
const vw = Number(arg("--vw") ?? 1440);
// novw: the --vw argument never took, so all three logs carry the SAME census.
const shown = mode === "novw" ? 1440 : vw;
const runs = mode === "blank" ? 0 : 12;
// What the counts line REPORTS, which is not always what the rows below show.
const DRIFTED = { drift: [3, 0], truncated: [137, 0], ambdrift: [0, 5] };
const said = DRIFTED[mode] ?? [mode === "dirty" ? 1 : 0, 0];
console.log("\n=== style census, viewport " + shown + " ===");
console.log(
  "ref runs: " + runs + "   cand runs: " + runs +
    "   mismatches: " + said[0] + "   ambiguous: " + said[1],
);
// pad is the giveaway: style-census indents a row by TWO spaces and
// census-count.mjs matches /^ {2}y=/, so one space is a parse the printer
// disagrees with.
const row = (y, pad) => {
  console.log("\n" + pad + "y=" + String(y).padStart(6) + ' "book an appointment"');
  console.log("    ref:  Inter | 400 | 16px | 24px | ls=normal | none | rgb(0, 0, 0)");
  console.log("    cand: Inter | 400 | 11px | 24px | ls=normal | none | rgb(0, 255, 255)");
};
if (mode === "drift") {
  for (const y of [100, 200, 300]) row(y, " ");
} else if (mode === "truncated") {
  for (let i = 1; i <= 100; i++) row(i * 10, "  ");
  console.log("\n  … and 37 more (truncated print, all counted)");
} else if (mode === "ambdrift") {
  console.log("\n--- AMBIGUOUS (5): one side has extra elements carrying this");
  for (const y of [100, 200, 300, 400, 500]) row(y, " ");
} else if (said[0]) {
  row(100, "  ");
}
process.exit(said[0] > 0 || said[1] > 0 ? 1 : 0);
`;

/** A skill directory holding only that stub. */
async function stubCensusSkill(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "match-census-"));
  await writeFile(join(dir, "style-census.mjs"), STUB_CENSUS, "utf-8");
  return dir;
}

/** Rewrite fields of the installed site's harness.json. */
async function patchHarness(cwd: string, patch: Record<string, unknown>): Promise<void> {
  const p = join(cwd, "matching/harness.json");
  const j = JSON.parse(await readFile(p, "utf-8")) as Record<string, unknown>;
  await writeFile(p, JSON.stringify({ ...j, ...patch }, null, 2) + "\n", "utf-8");
}

/** Give the seed's one page a real anchor list, the way a site does after
 *  Phase 1. The seed ships `anchors: []`, under which page-diff cuts a grid
 *  rather than "top + one per anchor" — so the two shapes are separate cases. */
async function patchHarnessAnchors(cwd: string, anchors: string[]): Promise<void> {
  const p = join(cwd, "matching/harness.json");
  const j = JSON.parse(await readFile(p, "utf-8")) as {
    pages: Record<string, Record<string, unknown> | undefined>;
  };
  const home = j.pages.home;
  if (!home) throw new Error("the seed's `home` page is missing from harness.json");
  home.anchors = anchors;
  await writeFile(p, JSON.stringify(j, null, 2) + "\n", "utf-8");
}

/** Install extra rows in the page table by duplicating the seed's `home`
 *  entry, so TOTALS declares more pages than a fixture measures. */
async function patchHarnessPages(cwd: string, keys: string[]): Promise<void> {
  const p = join(cwd, "matching/harness.json");
  const j = JSON.parse(await readFile(p, "utf-8")) as {
    pages: Record<string, Record<string, unknown> | undefined>;
  };
  const home = j.pages.home;
  if (!home) throw new Error("the seed's `home` page is missing from harness.json");
  for (const k of keys)
    j.pages[k] = { ...home, uid: k, ref: `/${k}`, cand: `/dev/match/${k}`, anchors: [] };
  await writeFile(p, JSON.stringify(j, null, 2) + "\n", "utf-8");
}

/** Run a command inside the installed site. Resolves either way: these gates
 *  are SUPPOSED to refuse, and the assertion is about which refusal — a helper
 *  that only ever rejected would make "exit 2 for some other reason" look the
 *  same as the refusal under test. */
async function runIn(
  cwd: string,
  cmd: string,
  args: string[],
  env: NodeJS.ProcessEnv = {},
): Promise<{ code: number | string; out: string }> {
  try {
    const { stdout, stderr } = await run(cmd, args, { cwd, env: { ...process.env, ...env } });
    return { code: 0, out: `${stdout}${stderr}` };
  } catch (e) {
    const err = e as { code?: number | string; stdout?: string; stderr?: string };
    return { code: err.code ?? "no-exit-code", out: `${err.stdout ?? ""}${err.stderr ?? ""}` };
  }
}

/** Install the harness into a fresh copy of the pristine fixture. */
async function install(): Promise<string> {
  const cwd = await copyFixtureToTmp(pristine);
  const result = await matchHarness(
    { path: cwd },
    { ref: "https://ref.test" },
    { spawn: noopSpawn },
  );
  expect(result.status).toBe("applied");
  return cwd;
}

describe("recipes/match-harness", () => {
  it("installs every template file on a clean site, in one commit", async () => {
    const cwd = await copyFixtureToTmp(pristine);
    const result = await matchHarness(
      { path: cwd },
      { ref: "https://ref.test" },
      { spawn: noopSpawn },
    );
    expect(result.status).toBe("applied");
    expect(result.commits).toHaveLength(1);
    expect(result.notes).toMatch(/branch: maint\/match-harness-/);
    for (const f of MATCH_HARNESS_FILES) {
      if (f.rel === "matching/harness.json") continue; // rendered from --ref
      expect(await readFile(join(cwd, f.rel), "utf-8")).toBe(f.template);
    }
  });

  // --- harness.json is the one rendered file: prove the render, not its absence

  it("renders harness.json from --ref with the matrix intact", async () => {
    const cwd = await copyFixtureToTmp(pristine);
    await matchHarness({ path: cwd }, { ref: "https://ref.test/" }, { spawn: noopSpawn });
    const raw = await read(cwd, "matching/harness.json");
    expect(raw).not.toContain("__REF__");
    const cfg = JSON.parse(raw) as Record<string, unknown>;
    expect(cfg.ref).toBe("https://ref.test"); // trailing slash stripped
    expect(cfg.cand).toBe("http://localhost:5173");
    expect(cfg.matrix).toEqual([1440, 834, 390]);
    // The rest of the seed must survive the parse/re-serialise round trip.
    expect(cfg.threshold).toBe(0.1);
    expect(cfg.maxHeightDelta).toBe(0.05);
    expect(cfg.candMark).toBe("_app/immutable");
    expect((cfg.pages as { home: { uid: string; spec: string } }).home).toMatchObject({
      uid: "home",
      spec: "home",
    });
  });

  it("applies --cand and --matrix (a text replace on the seed would silently drop them)", async () => {
    const cwd = await copyFixtureToTmp(pristine);
    await matchHarness(
      { path: cwd },
      { ref: "https://ref.test", cand: "http://localhost:4173", matrix: [1280, 768] },
      { spawn: noopSpawn },
    );
    const cfg = JSON.parse(await read(cwd, "matching/harness.json")) as Record<string, unknown>;
    expect(cfg.cand).toBe("http://localhost:4173");
    expect(cfg.matrix).toEqual([1280, 768]);
  });

  it("writes scrollPageTime into a new harness.json, after maxHeightDelta, when asked", async () => {
    // A Blux site needs 250 (reddoorla/the-tower-burbank#20): its reference
    // loads photos and reveals from timers.
    const cwd = await copyFixtureToTmp(pristine);
    await matchHarness(
      { path: cwd },
      { ref: "https://ref.test", scrollPageTime: 250 },
      { spawn: noopSpawn },
    );
    const raw = await read(cwd, "matching/harness.json");
    const cfg = JSON.parse(raw) as Record<string, unknown>;
    expect(cfg.scrollPageTime).toBe(250);
    expect(Object.keys(cfg).indexOf("scrollPageTime")).toBe(
      Object.keys(cfg).indexOf("maxHeightDelta") + 1,
    );
    // and the gate reads it
    const env = await runIn(cwd, "node", ["matching/harness.mjs", "--env"]);
    expect(env.out).toMatch(/^SCROLL_PAGE_TIME='250'$/m);
  });

  it("writes no scrollPageTime key without the option — a non-Blux site is as before", async () => {
    const cwd = await copyFixtureToTmp(pristine);
    await matchHarness({ path: cwd }, { ref: "https://ref.test" }, { spawn: noopSpawn });
    const cfg = JSON.parse(await read(cwd, "matching/harness.json")) as Record<string, unknown>;
    expect("scrollPageTime" in cfg).toBe(false);
  });

  it("never rewrites an existing site's harness.json to add scrollPageTime", async () => {
    // harness.json is the SITE's record. A re-run with the option must not
    // touch it; the site adds the key itself, with a LEDGER line.
    const cwd = await install();
    const before = await read(cwd, "matching/harness.json");
    await matchHarness(
      { path: cwd },
      { ref: "https://ref.test", scrollPageTime: 250 },
      { spawn: noopSpawn },
    );
    expect(await read(cwd, "matching/harness.json")).toBe(before);
  });

  // #2382: an option the caller gives that the site's harness.json does not hold
  // is named, never silently dropped. The file is the site's, so the note says
  // which key to set by hand.
  describe("a flag the site's harness.json does not hold is named (#2382)", () => {
    const harnessNotes = (r: { notes?: string }) =>
      (r.notes ?? "").split("; ").filter((n) => n.includes("harness.json"));
    // A site's own edit is committed, as a site's is: a run refuses a dirty tree.
    const editCommitted = async (cwd: string, patch: Record<string, unknown>) => {
      await patchHarness(cwd, patch);
      await run("git", ["commit", "-qam", "site edit"], { cwd });
    };

    it("names --scroll-page-time when the installed site has no key, and leaves the file alone", async () => {
      const cwd = await install();
      const before = await read(cwd, "matching/harness.json");
      const r = await matchHarness(
        { path: cwd },
        { ref: "https://ref.test", scrollPageTime: 250 },
        { spawn: noopSpawn },
      );
      expect(await read(cwd, "matching/harness.json")).toBe(before);
      const [note] = harnessNotes(r);
      expect(note).toMatch(/scrollPageTime none/);
      expect(note).toMatch(/--scroll-page-time asks for 250/);
      expect(note).toMatch(/site's own file/);
      expect(note).toMatch(/by hand/);
    });

    it("names a different value already in the site's file, for each option given", async () => {
      const cwd = await install();
      await editCommitted(cwd, { scrollPageTime: 100 });
      const r = await matchHarness(
        { path: cwd },
        {
          ref: "https://ref.test/other",
          cand: "http://localhost:4173",
          matrix: [1280, 768],
          scrollPageTime: 250,
        },
        { spawn: noopSpawn },
      );
      const notes = harnessNotes(r).join("\n");
      expect(notes).toMatch(
        /ref "https:\/\/ref\.test" but --ref asks for "https:\/\/ref\.test\/other"/,
      );
      expect(notes).toMatch(
        /cand "http:\/\/localhost:5173" but --cand asks for "http:\/\/localhost:4173"/,
      );
      expect(notes).toMatch(/matrix \[1440,834,390\] but --matrix asks for \[1280,768\]/);
      expect(notes).toMatch(/scrollPageTime 100 but --scroll-page-time asks for 250/);
    });

    it("says nothing for a value that is already there, or for a default the caller did not give", async () => {
      const cwd = await install();
      await editCommitted(cwd, { scrollPageTime: 250 });
      const r = await matchHarness(
        { path: cwd },
        { ref: "https://ref.test", scrollPageTime: 250 },
        { spawn: noopSpawn },
      );
      expect(harnessNotes(r)).toEqual([]);
      const bare = await matchHarness(
        { path: cwd },
        { ref: "https://ref.test" },
        { spawn: noopSpawn },
      );
      expect(harnessNotes(bare)).toEqual([]);
    });

    it("reads a trailing slash on the site's ref as the same ref", async () => {
      const cwd = await install();
      await editCommitted(cwd, { ref: "https://ref.test/" });
      const r = await matchHarness(
        { path: cwd },
        { ref: "https://ref.test" },
        { spawn: noopSpawn },
      );
      expect(harnessNotes(r)).toEqual([]);
    });

    it("says nothing for --scroll-page-time 0 on a site with no key, since no key means 0", async () => {
      const cwd = await install();
      const r = await matchHarness(
        { path: cwd },
        { ref: "https://ref.test", scrollPageTime: 0 },
        { spawn: noopSpawn },
      );
      expect(harnessNotes(r)).toEqual([]);
    });

    it("names --scroll-page-time 0 against a site that has a non-zero value", async () => {
      const cwd = await install();
      await editCommitted(cwd, { scrollPageTime: 250 });
      const r = await matchHarness(
        { path: cwd },
        { ref: "https://ref.test", scrollPageTime: 0 },
        { spawn: noopSpawn },
      );
      expect(harnessNotes(r).join("\n")).toMatch(
        /scrollPageTime 250 but --scroll-page-time asks for 0/,
      );
    });

    it("says it could not compare when the site's harness.json does not parse", async () => {
      const cwd = await install();
      await writeFile(join(cwd, "matching/harness.json"), "{ not json", "utf-8");
      await run("git", ["commit", "-qam", "site edit"], { cwd });
      const r = await matchHarness(
        { path: cwd },
        { ref: "https://ref.test", matrix: [1280] },
        { spawn: noopSpawn },
      );
      expect(harnessNotes(r).join("\n")).toMatch(/could not be (parsed|compared)/);
    });

    it("writes no scrollPageTime key on a new install for --scroll-page-time 0", async () => {
      const cwd = await copyFixtureToTmp(pristine);
      await matchHarness(
        { path: cwd },
        { ref: "https://ref.test", scrollPageTime: 0 },
        { spawn: noopSpawn },
      );
      const cfg = JSON.parse(await read(cwd, "matching/harness.json")) as Record<string, unknown>;
      expect("scrollPageTime" in cfg).toBe(false);
    });
  });

  it("refuses without a usable --ref, and writes nothing", async () => {
    const cwd = await copyFixtureToTmp(pristine);
    for (const ref of ["", "ref.test", "ftp://ref.test"]) {
      const result = await matchHarness({ path: cwd }, { ref }, { spawn: noopSpawn });
      expect(result.status).toBe("failed");
      expect(result.commits).toEqual([]);
      expect(result.notes).toContain("--ref <url> is required");
    }
    // "writes nothing" means the whole install, not one file: assert the
    // directory the recipe would have had to create is absent, so the case
    // cannot pass because only harness.mjs happened to be skipped.
    expect(await exists(cwd, "matching")).toBe(false);
    expect(await exists(cwd, "src/routes/dev/match/[uid]/+page.svelte")).toBe(false);
    await expect(read(cwd, "matching/harness.mjs")).rejects.toThrow();
  });

  // --- never overwrite a record: both directions of the byte-compare

  it("safe-replaces a recipe-owned script that still matches a previously shipped render", async () => {
    const cwd = await copyFixtureToTmp(pristine);
    const v1 = "#!/usr/bin/env bash\n# harness gate, previous shipped version\nexit 0\n";
    await seed(cwd, "matching/gate.sh", v1);

    const result = await matchHarness(
      { path: cwd },
      { ref: "https://ref.test" },
      { spawn: noopSpawn, previous: { "matching/gate.sh": [v1] } },
    );
    expect(result.status).toBe("applied");
    expect(await read(cwd, "matching/gate.sh")).toBe(GATE_SH_TEMPLATE);
    expect(result.notes).toContain("matching/gate.sh upgraded from a previous version");
  });

  // --- and the table that mechanism reads is not empty
  //
  // It was: MATCH_HARNESS_PREVIOUS shipped as `{}` under the comment "Empty at
  // v1 — nothing has shipped", which was already false — 29-navy carried the v1
  // render byte-identical. With an empty table planFileWrite returns "flag" for
  // every site that has the recipe installed (index.ts:88-89), so a fix to a
  // recipe-owned script reaches none of them and each keeps the broken file
  // under the note "differs from the shipped template … (hand-edited?)".

  /** The pre-fix gate.sh: the one whose ALL DONE is unconditional and uncounted. */
  const shippedV1Gate = (): string | undefined =>
    (MATCH_HARNESS_PREVIOUS["matching/gate.sh"] ?? []).find((b) =>
      b.endsWith('\necho "ALL DONE ($TAG)"\n'),
    );

  it("carries the render it previously shipped forward, per recipe-owned path", async () => {
    expect(Object.keys(MATCH_HARNESS_PREVIOUS)).toContain("matching/gate.sh");
    const v1 = shippedV1Gate();
    expect(v1, "no entry looks like the pre-fix gate.sh").toBeDefined();
    // ...and it really is the OLD body, not a copy of the current template.
    expect(v1).not.toContain("page(s) measured");
    expect(v1).not.toContain("--check-run");
    expect(GATE_SH_TEMPLATE).not.toBe(v1);
  });

  it("UPGRADES a site running the shipped v1 gate.sh rather than flagging it", async () => {
    const v1 = shippedV1Gate();
    expect(v1).toBeDefined();
    const cwd = await copyFixtureToTmp(pristine);
    await seed(cwd, "matching/gate.sh", v1 as string);

    // No injected `previous`: this run must consult the REAL shipped table,
    // which is what an installed site's upgrade actually goes through.
    const result = await matchHarness(
      { path: cwd },
      { ref: "https://ref.test" },
      { spawn: noopSpawn },
    );
    expect(result.status).toBe("applied");
    expect(await read(cwd, "matching/gate.sh")).toBe(GATE_SH_TEMPLATE);
    expect(result.notes).toContain("matching/gate.sh upgraded from a previous version");
    expect(result.notes).not.toContain("differs from the shipped template");
  });

  it("flags a hand-edited recipe-owned script and leaves it byte-for-byte alone", async () => {
    const cwd = await copyFixtureToTmp(pristine);
    const v1 = "#!/usr/bin/env bash\n# harness gate, previous shipped version\nexit 0\n";
    const handEdited = `${v1}# operator added this line\n`;
    await seed(cwd, "matching/gate.sh", handEdited);

    const result = await matchHarness(
      { path: cwd },
      { ref: "https://ref.test" },
      { spawn: noopSpawn, previous: { "matching/gate.sh": [v1] } },
    );
    expect(result.status).toBe("applied"); // the other 16 files still install
    expect(await read(cwd, "matching/gate.sh")).toBe(handEdited);
    expect(result.notes).toContain(
      "matching/gate.sh differs from the shipped template and was left alone",
    );
    expect(result.notes).not.toContain("matching/gate.sh upgraded");
    // and the rest of the install still happened
    expect(await read(cwd, "matching/next.mjs")).not.toBe(handEdited);
  });

  it("treats a CRLF / trailing-whitespace-only difference as still ours, not a hand edit", async () => {
    const cwd = await copyFixtureToTmp(pristine);
    const reformatted = `${GATE_SH_TEMPLATE.replace(/\n/g, "\r\n").replace(/\r\n/g, "  \r\n")}\r\n`;
    await seed(cwd, "matching/gate.sh", reformatted);

    const result = await matchHarness(
      { path: cwd },
      { ref: "https://ref.test" },
      { spawn: noopSpawn },
    );
    expect(result.notes ?? "").not.toContain("matching/gate.sh");
    expect(await read(cwd, "matching/gate.sh")).toBe(reformatted); // skipped, untouched
  });

  it("never rewrites a site-owned record, and never flags one", async () => {
    const cwd = await copyFixtureToTmp(pristine);
    const ledger = "# Deviations ledger\n\n## 2026-09-01 — hero mask, 3px\n\nReal content.\n";
    await seed(cwd, "matching/LEDGER.md", ledger);

    const result = await matchHarness(
      { path: cwd },
      { ref: "https://ref.test" },
      { spawn: noopSpawn },
    );
    expect(await read(cwd, "matching/LEDGER.md")).toBe(ledger);
    expect(ledger).not.toBe(LEDGER_MD_TEMPLATE); // the fixture really did differ
    expect(result.notes ?? "").not.toContain("matching/LEDGER.md");
  });

  it("leaves an operator-written harness.json alone (it is the site's configuration)", async () => {
    const cwd = await copyFixtureToTmp(pristine);
    const mine = `${JSON.stringify({ ref: "https://mine.test", pages: {} }, null, 2)}\n`;
    await seed(cwd, "matching/harness.json", mine);

    await matchHarness({ path: cwd }, { ref: "https://ref.test" }, { spawn: noopSpawn });
    expect(await read(cwd, "matching/harness.json")).toBe(mine);
  });

  // --- what is handed to the site's prettier

  /** Records every spawn the recipe makes. `SITE_PRETTIER` stands in for a
   *  populated `node_modules/.bin` so these cases can assert the absolute-path
   *  invocation without installing ~20 devDependencies into the fixture. */
  const SITE_PRETTIER = "/site/node_modules/.bin/prettier";
  type Call = { cmd: string; args: readonly string[]; opts?: SpawnOptions };
  function recorder(code = 0): { calls: Call[]; spawn: SpawnFn } {
    const calls: Call[] = [];
    const spawn: SpawnFn = async (cmd, args, opts) => {
      calls.push({ cmd, args, ...(opts !== undefined ? { opts } : {}) });
      return { code, stdout: "", stderr: "" };
    };
    return { calls, spawn };
  }

  it("hands the site's prettier only files the SITE owns — never one the recipe owns", async () => {
    const cwd = await copyFixtureToTmp(pristine);
    const { calls, spawn } = recorder();
    await matchHarness(
      { path: cwd },
      { ref: "https://ref.test" },
      { spawn, resolvePrettier: async () => SITE_PRETTIER },
    );

    expect(calls).toHaveLength(1);
    // No `exec`/`prettier` filter: after the fix there is no `pnpm exec` argv to
    // strip, so a re-introduced one shows up here as two extra "paths".
    const paths = calls[0]!.args.filter((a) => !a.startsWith("-"));

    // GRANTS: every site-owned record the install wrote is handed over, so this
    // cannot pass by handing prettier nothing at all.
    expect([...paths].sort()).toEqual([...owned("site").map((f) => f.rel), "CLAUDE.md"].sort());
    // DENIES: and not one recipe-owned file. Named individually so the failure
    // message says which — the whole class, not the two that happen to reflow.
    for (const f of owned("recipe"))
      expect(paths, `${f.rel} is recipe-owned and must never be formatted`).not.toContain(f.rel);
    // Neither ignore file: prettier has no parser for them.
    expect(paths).not.toContain(".gitignore");
    expect(paths).not.toContain(".prettierignore");
  });

  it("runs the SITE's own prettier by absolute path, under a timeout — never `pnpm exec`", async () => {
    const cwd = await copyFixtureToTmp(pristine);
    const { calls, spawn } = recorder();
    const result = await matchHarness(
      { path: cwd },
      { ref: "https://ref.test" },
      { spawn, resolvePrettier: async () => SITE_PRETTIER },
    );

    expect(calls).toHaveLength(1);
    expect(calls[0]!.cmd).toBe(SITE_PRETTIER);
    expect(calls[0]!.args[0]).toBe("--write");
    expect(calls[0]!.args).not.toContain("exec");
    // Without a timeout the fleet's default spawn never detaches and never
    // kills: an implicit install in a client repo would run unbounded.
    expect(calls[0]!.opts?.timeoutMs).toBe(60_000);
    expect(calls[0]!.opts?.cwd).toBe(cwd);
    // The green is positive: the target's own prettier ran and exited 0, so
    // there is nothing to flag.
    expect(result.status).toBe("applied");
    expect(result.notes ?? "").not.toContain(PRETTIER_FLAG_NOTE);
  });

  it("resolves that prettier from the checkout itself when none is injected", async () => {
    const cwd = await copyFixtureToTmp(pristine);
    // node_modules must be ignored first or the clean-tree gate throws on it.
    await seed(cwd, ".gitignore", "node_modules\n");
    await mkdir(join(cwd, "node_modules", ".bin"), { recursive: true });
    await writeFile(join(cwd, "node_modules", ".bin", "prettier"), "#!/bin/sh\nexit 0\n", "utf-8");
    const { calls, spawn } = recorder();

    await matchHarness({ path: cwd }, { ref: "https://ref.test" }, { spawn });

    // Not merely "not pnpm": the exact binary inside THIS checkout.
    expect(calls.map((c) => c.cmd)).toEqual([
      await realpath(join(cwd, "node_modules", ".bin", "prettier")),
    ]);
  });

  it("never shells out into a clone with no prettier: it skips, flags, and still commits", async () => {
    // The fleet path exactly — `prepareFleetSites` clones and never installs,
    // so every site arrives without node_modules. Nothing may run there.
    const cwd = await copyFixtureToTmp(pristine);
    const { calls, spawn } = recorder();
    const result = await matchHarness({ path: cwd }, { ref: "https://ref.test" }, { spawn });

    expect(calls).toEqual([]);
    expect(result.status).toBe("applied");
    expect(result.commits).toHaveLength(1);
    expect(result.notes).toContain(PRETTIER_FLAG_NOTE);
  });

  it("owns the route, its page and the fixture test; the site owns the records", () => {
    // The two guards above and below are computed from `owner`, so a mislabelled
    // file would move silently between them. This is the literal census.
    expect(
      owned("recipe")
        .map((f) => f.rel)
        .sort(),
    ).toEqual(
      [
        "matching/build-spec.mjs",
        "matching/census-count.mjs",
        "matching/census.sh",
        "matching/gate.sh",
        "matching/harness.mjs",
        "matching/next.mjs",
        "matching/strikes.mjs",
        "src/lib/site-pages.test.ts",
        "src/routes/dev/match/[uid]/+page.server.ts",
        "src/routes/dev/match/[uid]/+page.svelte",
      ].sort(),
    );
    expect(
      owned("site")
        .map((f) => f.rel)
        .sort(),
    ).toEqual(
      [
        "matching/LEDGER.md",
        "matching/census-deviations.mjs",
        "matching/floors.mjs",
        "matching/harness.json",
        "matching/spec-sections/_chrome.md",
        "matching/spec-sections/_header.md",
        "src/lib/site-pages.js",
      ].sort(),
    );
  });

  it("a site whose prettier config differs cannot break the NEXT upgrade", async () => {
    const cwd = await foreignPrettierSite();

    const first = await matchHarness(
      { path: cwd },
      { ref: "https://ref.test" },
      { spawn: realPrettierSpawn, resolvePrettier: async () => prettierBin },
    );
    expect(first.status).toBe("applied");

    // POSITIVE CONTROL: the formatter really ran, and really does disagree with
    // the template style. site-pages.js is site-owned, sits in the same
    // directory as a recipe-owned file, and comes back rewritten. Without this
    // the case passes just as well when prettier never ran at all.
    const sitePages = owned("site").find((f) => f.rel === "src/lib/site-pages.js")!;
    expect(await read(cwd, sitePages.rel)).not.toBe(sitePages.template);

    // And every recipe-owned file is still byte-identical to its template.
    for (const f of owned("recipe"))
      expect(await read(cwd, f.rel), `${f.rel} was reformatted on install`).toBe(f.template);

    // So the second run has nothing to flag and nothing to do. Before the fix
    // this reported three files "hand-edited" and could never upgrade them.
    const second = await matchHarness(
      { path: cwd },
      { ref: "https://ref.test" },
      { spawn: realPrettierSpawn, resolvePrettier: async () => prettierBin },
    );
    expect(second.status).toBe("noop");
    expect(second.notes ?? "").not.toContain("differs from the shipped template");
  });

  // --- the two halves joined (#740)
  //
  // `resolveTargetPrettier` REALPATHS the site's `node_modules/.bin/prettier`
  // and the recipe spawns that absolute path. The recorder case above proves
  // the path; the real-prettier cases above inject `resolvePrettier` and run
  // the repo's prettier un-realpathed. Nothing had ever executed what the
  // resolver returns. On a pnpm site `.bin/prettier` is a 755 shim and realpath
  // is the identity, so the distinction never bit; on an npm or yarn site it is
  // a SYMLINK into `node_modules/prettier/bin/prettier.cjs`, and the spawn runs
  // whatever that resolves to.

  /** An npm/yarn-shaped install: `node_modules/prettier` is this repo's prettier
   *  package and `.bin/prettier` a RELATIVE symlink into its bin — the shape
   *  `resolveTargetPrettier`'s realpath exists for. */
  async function npmShapedPrettierSite(binTarget: string): Promise<string> {
    const cwd = await foreignPrettierSite();
    // node_modules must be ignored first or the clean-tree gate throws on it.
    await seed(cwd, ".gitignore", "node_modules\n");
    await mkdir(join(cwd, "node_modules", ".bin"), { recursive: true });
    await symlink(binTarget, join(cwd, "node_modules", ".bin", "prettier"));
    return cwd;
  }

  it("runs the prettier the resolver finds — a real spawn, a real symlinked binary, no override", async () => {
    const pkg = await realpath(resolve(here, "../../node_modules/prettier"));
    const cwd = await npmShapedPrettierSite("../prettier/bin/prettier.cjs");
    await symlink(pkg, join(cwd, "node_modules", "prettier"));
    // The realpath crosses BOTH links and lands on a file that is not the
    // symlink the site holds.
    const resolved = await realpath(join(cwd, "node_modules", ".bin", "prettier"));
    expect(resolved).not.toBe(join(cwd, "node_modules", ".bin", "prettier"));
    expect(resolved.endsWith("/prettier.cjs")).toBe(true);

    // No `spawn` double, no `resolvePrettier` override: the recipe resolves and
    // executes on its own.
    const result = await matchHarness(
      { path: cwd },
      { ref: "https://ref.test" },
      { spawn: defaultSpawn },
    );
    expect(result.status).toBe("applied");
    expect(result.notes ?? "").not.toContain(PRETTIER_FLAG_NOTE);

    // POSITIVE CONTROL, same as the injected case: the site's own config
    // (tabs, single quotes) rewrote a site-owned record, so prettier really
    // executed through the resolved path. And no recipe-owned file moved.
    const sitePages = owned("site").find((f) => f.rel === "src/lib/site-pages.js")!;
    expect(await read(cwd, sitePages.rel)).not.toBe(sitePages.template);
    for (const f of owned("recipe"))
      expect(await read(cwd, f.rel), `${f.rel} was reformatted on install`).toBe(f.template);
  });

  it("a symlink into a non-executable prettier flags, and never throws", async () => {
    // The npm/yarn shape with the executable bit missing on the TARGET: the
    // symlink resolves cleanly, so `resolveTargetPrettier` returns a real path,
    // and it is the spawn that fails (EACCES). That must land as the documented
    // degraded path — commit + PRETTIER_FLAG_NOTE — not as an uncaught throw
    // that force-restores the checkout.
    const cwd = await npmShapedPrettierSite("../prettier-noexec/bin/prettier.cjs");
    const target = join(cwd, "node_modules", "prettier-noexec", "bin", "prettier.cjs");
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, "#!/usr/bin/env node\nprocess.exit(0);\n", { mode: 0o644 });
    await chmod(target, 0o644);
    expect(await realpath(join(cwd, "node_modules", ".bin", "prettier"))).toBe(
      await realpath(target),
    );

    const result = await matchHarness(
      { path: cwd },
      { ref: "https://ref.test" },
      { spawn: defaultSpawn },
    );
    expect(result.status).toBe("applied");
    expect(result.commits).toHaveLength(1);
    expect(result.notes).toContain(PRETTIER_FLAG_NOTE);
    // Nothing was formatted: the site-owned record is still the template.
    const sitePages = owned("site").find((f) => f.rel === "src/lib/site-pages.js")!;
    expect(await read(cwd, sitePages.rel)).toBe(sitePages.template);
  });

  it("puts every recipe-owned file in the site's .prettierignore, brackets escaped", async () => {
    const cwd = await foreignPrettierSite();
    await matchHarness(
      { path: cwd },
      { ref: "https://ref.test" },
      { spawn: realPrettierSpawn, resolvePrettier: async () => prettierBin },
    );
    const prettier = await import("prettier");
    const ignorePath = [join(cwd, ".gitignore"), join(cwd, ".prettierignore")];

    for (const f of owned("recipe")) {
      const info = await prettier.getFileInfo(join(cwd, f.rel), { ignorePath });
      expect(info.ignored, `${f.rel} is not ignored by the site's own prettier`).toBe(true);
    }
    // CONTROL: the ignore stays narrow — a site record is still checked. eslint
    // does not lint Markdown, so prettier is the only style check it has.
    expect(
      (await prettier.getFileInfo(join(cwd, "matching/LEDGER.md"), { ignorePath })).ignored,
    ).toBe(false);

    // harness.json is SITE-owned, so the loop above does not reach it, and its
    // line in the block was removable with nothing going red. It is data the
    // recipe seeds and the operator then edits by hand — the page table, the
    // two hosts, the matrix — and re-flowing it is the one way this recipe can
    // still churn a file it does not own.
    expect(
      (await prettier.getFileInfo(join(cwd, "matching/harness.json"), { ignorePath })).ignored,
      "matching/harness.json is not ignored by the site's own prettier",
    ).toBe(true);

    // The ignore is doing real work, not covering files that already match:
    // read through the config this site resolves, BYPASSING the ignore, and the
    // template fails. Otherwise "clean" and "ignored" look the same.
    for (const rel of [
      "src/routes/dev/match/[uid]/+page.server.ts",
      "src/routes/dev/match/[uid]/+page.svelte",
      "src/lib/site-pages.test.ts",
    ]) {
      const cfg = await prettier.resolveConfig(join(cwd, rel));
      const tmpl = MATCH_HARNESS_FILES.find((f) => f.rel === rel)!.template;
      expect(
        await prettier.check(tmpl, { ...cfg, filepath: join(cwd, rel) }),
        `${rel} already matches this site's style — the case would prove nothing`,
      ).toBe(false);
    }

    // The point of all of it: the site's first `prettier --check .` is green.
    const check = await run(prettierBin, ["--check", "."], { cwd }).then(
      () => ({ code: 0 as number | string, out: "" }),
      (e: { code?: number | string; stdout?: string; stderr?: string }) => ({
        code: e.code ?? "no-exit-code",
        out: `${e.stdout ?? ""}${e.stderr ?? ""}`,
      }),
    );
    expect(check.code, check.out).toBe(0);
  });

  it("flags — but still commits — when the site's prettier cannot run", async () => {
    const cwd = await copyFixtureToTmp(pristine);
    const { calls, spawn } = recorder(1);
    const result = await matchHarness(
      { path: cwd },
      { ref: "https://ref.test" },
      { spawn, resolvePrettier: async () => SITE_PRETTIER },
    );
    // Distinct from the skip case above: prettier WAS found and WAS run, and it
    // is its non-zero exit — not its absence — that raises the flag.
    expect(calls).toHaveLength(1);
    expect(result.status).toBe("applied");
    expect(result.commits).toHaveLength(1);
    expect(result.notes).toContain(PRETTIER_FLAG_NOTE);
  });

  it("a run that wrote nothing is note-free, even with no prettier to run", async () => {
    const cwd = await copyFixtureToTmp(pristine);
    const { calls, spawn } = recorder(0);
    // No resolvePrettier override: the fixture has no node_modules, so the REAL
    // resolver finds nothing and the format is skipped and flagged.
    const first = await matchHarness({ path: cwd }, { ref: "https://ref.test" }, { spawn });
    expect(first.status).toBe("applied");
    expect(first.notes).toContain(PRETTIER_FLAG_NOTE);

    const second = await matchHarness({ path: cwd }, { ref: "https://ref.test" }, { spawn });
    // The emptiness guard, which nothing else measures. Drop
    // `if (toFormat.length > 0)` and this run — which wrote no file and has
    // nothing to format — still tells the operator to go and check CI's
    // formatting. A note that fires on a no-op is a note that stops being read.
    expect(second.status).toBe("noop");
    expect(second.notes ?? "").not.toContain(PRETTIER_FLAG_NOTE);
    // and nothing was spawned on either run: the skip is a skip
    expect(calls).toHaveLength(0);
  });

  // --- the three marked blocks

  it("creates an absent merge target holding exactly the marker and the block", async () => {
    const cwd = await copyFixtureToTmp(pristine);
    // The fixture ships none of the three.
    for (const rel of [".gitignore", ".prettierignore", "CLAUDE.md"]) {
      await expect(read(cwd, rel)).rejects.toThrow();
    }
    await matchHarness({ path: cwd }, { ref: "https://ref.test" }, { spawn: noopSpawn });
    // ...and its TERMINATOR. The marker alone only says where the region
    // begins; without an end the region can never be replaced, only appended
    // after, which is what #739 was.
    expect(await read(cwd, ".gitignore")).toBe(
      `${GITIGNORE_MARKER}\n${GITIGNORE_BLOCK}\n${GITIGNORE_END_MARKER}\n`,
    );
    expect(await read(cwd, ".prettierignore")).toBe(
      `${PRETTIERIGNORE_MARKER}\n${PRETTIERIGNORE_BLOCK}\n${PRETTIERIGNORE_END_MARKER}\n`,
    );
    expect(await read(cwd, "CLAUDE.md")).toBe(
      `${CLAUDE_MD_MARKER}\n${CLAUDE_MD_BLOCK}\n${CLAUDE_MD_END_MARKER}\n`,
    );
  });

  it("appends to a present merge target without disturbing what was there", async () => {
    const cwd = await copyFixtureToTmp(pristine);
    await seed(cwd, ".gitignore", "node_modules\n.svelte-kit\n");
    await seed(cwd, "CLAUDE.md", "# Site rules\n\nExisting prose."); // no trailing newline

    await matchHarness({ path: cwd }, { ref: "https://ref.test" }, { spawn: noopSpawn });

    const gitignore = await read(cwd, ".gitignore");
    expect(gitignore.startsWith("node_modules\n.svelte-kit\n")).toBe(true);
    expect(gitignore).toContain(GITIGNORE_MARKER);
    expect(gitignore).toContain("!matching/PAUSED");

    const claude = await read(cwd, "CLAUDE.md");
    expect(claude.startsWith("# Site rules\n\nExisting prose.\n")).toBe(true);
    expect(claude).toContain(CLAUDE_MD_MARKER);
  });

  // --- idempotency

  it("is a noop on a second run: no second commit, no duplicated block", async () => {
    const cwd = await copyFixtureToTmp(pristine);
    const first = await matchHarness(
      { path: cwd },
      { ref: "https://ref.test" },
      { spawn: noopSpawn },
    );
    expect(first.status).toBe("applied");

    const second = await matchHarness(
      { path: cwd },
      { ref: "https://ref.test" },
      { spawn: noopSpawn },
    );
    expect(second.status).toBe("noop");
    expect(second.commits).toEqual([]);

    expect(occurrences(await read(cwd, ".gitignore"), GITIGNORE_MARKER)).toBe(1);
    expect(occurrences(await read(cwd, ".prettierignore"), PRETTIERIGNORE_MARKER)).toBe(1);
    expect(occurrences(await read(cwd, "CLAUDE.md"), CLAUDE_MD_MARKER)).toBe(1);
    // and the block bodies too, not just their markers
    expect(occurrences(await read(cwd, ".gitignore"), "!matching/PAUSED")).toBe(1);
    expect(occurrences(await read(cwd, "CLAUDE.md"), "### Round protocol")).toBe(1);

    // every installed file is still byte-identical to the template
    for (const f of MATCH_HARNESS_FILES) {
      if (f.rel === "matching/harness.json") continue;
      expect(await read(cwd, f.rel)).toBe(f.template);
    }
  });

  describe("a site that retired its /dev/match route", () => {
    const ROUTE = MATCH_HARNESS_FILES.map((f) => f.rel).filter((r) => r.includes("/dev/match/"));

    async function retire(rels: readonly string[]): Promise<string> {
      const cwd = await install();
      await run("git", ["rm", "-q", "--", ...rels], { cwd });
      await run("git", ["commit", "-qm", "retire the route"], { cwd });
      return cwd;
    }
    const rerun = (cwd: string, previous?: Record<string, readonly string[]>) =>
      matchHarness(
        { path: cwd },
        { ref: "https://ref.test" },
        previous ? { spawn: noopSpawn, previous } : { spawn: noopSpawn },
      );

    it("does not get it back on a re-run, which says so", async () => {
      expect(ROUTE).toHaveLength(2);
      const cwd = await retire(ROUTE);
      const again = await rerun(cwd);
      expect(again.status).toBe("noop");
      expect(again.notes).toMatch(/no \/dev\/match route.*left without it/);
      for (const rel of ROUTE) await expect(read(cwd, rel)).rejects.toThrow(/ENOENT/);
    });

    it("still gets its other scripts upgraded", async () => {
      const cwd = await retire(ROUTE);
      const next = "matching/next.mjs";
      await writeFile(join(cwd, next), "// an older render\n", "utf-8");
      await run("git", ["commit", "-qam", "older"], { cwd });
      const again = await rerun(cwd, { [next]: ["// an older render\n"] });
      expect(again.status).toBe("applied");
      expect(await read(cwd, next)).toBe(MATCH_HARNESS_FILES.find((f) => f.rel === next)!.template);
      for (const rel of ROUTE) await expect(read(cwd, rel)).rejects.toThrow(/ENOENT/);
    });

    it("does not claim the route in the commit when it installs a missing script", async () => {
      const cwd = await retire([...ROUTE, "matching/strikes.mjs"]);
      expect((await rerun(cwd)).status).toBe("applied");
      const { stdout } = await run("git", ["log", "-1", "--format=%s"], { cwd });
      expect(stdout.trim()).toBe("feat: install the matching harness (matching/ gate scripts)");
    });

    it("gets a half-missing route repaired: one file gone is not a retirement", async () => {
      const cwd = await retire([ROUTE[0]!]);
      const again = await rerun(cwd);
      expect(again.status).toBe("applied");
      expect(await read(cwd, ROUTE[0]!)).toBe(
        MATCH_HARNESS_FILES.find((f) => f.rel === ROUTE[0])!.template,
      );
    });
  });

  // --- the installed harness EXECUTES
  //
  // Everything above proves the recipe copied bytes. The three cases below
  // shell out into the installed site and prove the copied thing runs: each
  // must refuse for its own stated reason, not merely exit non-zero.

  it("next.mjs refuses on an empty corpus rather than reporting a score", async () => {
    const cwd = await install();

    // The pause switch is the FIRST thing next.mjs evaluates and exits 0 on. If
    // the recipe ever installed a PAUSED file this case would pass without
    // reaching the guard it is actually about.
    expect(await exists(cwd, "matching/PAUSED")).toBe(false);

    const { code, out } = await runIn(cwd, "node", ["matching/next.mjs"]);
    expect(out).toMatch(/no parseable gate run/);
    expect(code).toBe(2);
    // not a module-resolution or JSON-parse crash dressed up as a refusal
    expect(out).not.toMatch(/Cannot find module|SyntaxError|ERR_MODULE_NOT_FOUND/);
  });

  it("gate.sh refuses the seeded reference: refMark is empty until someone names one", async () => {
    const cwd = await install();
    const skill = await stubSkill();

    const { code, out } = await runIn(cwd, "bash", ["matching/gate.sh", "smoke", "home"], {
      MATCHING_SKILL_DIR: skill,
    });
    expect(out).toMatch(/refMark is empty/);
    expect(code).toBe(2);
    // The seed ships refMark: "" on purpose — a fresh install cannot produce a
    // score until someone names a string only the reference serves. Prove it is
    // THAT refusal: the schema preflight was passed, and Phase 1 was never
    // reached.
    expect(out).not.toMatch(/report schema/);
    expect(out).not.toMatch(/REFUSED: no '## home' section/);
  });

  it("gate.sh reaches the Phase 1 refusal once the reference verifies", async () => {
    const cwd = await install();
    const skill = await stubSkill();

    const server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("REFMARK-OK");
    });
    try {
      await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
      const { port } = server.address() as AddressInfo;
      await patchHarness(cwd, { ref: `http://127.0.0.1:${port}`, refMark: "REFMARK-OK" });

      const { code, out } = await runIn(cwd, "bash", ["matching/gate.sh", "smoke", "home"], {
        MATCHING_SKILL_DIR: skill,
      });
      // Same exit code as the case above, a DIFFERENT refusal: --check-ref now
      // passes, so the run gets as far as the spec preflight. This is the
      // sentence the matching skill's gate names, produced by the template on a
      // site that has never had a spec written.
      expect(out).toMatch(/REFUSED: no '## home' section in matching\/SPEC\.md/);
      expect(out).toMatch(/GATE INCOMPLETE \(smoke\)/);
      expect(code).toBe(2);
      expect(out).not.toMatch(/refMark is empty/);
      expect(out).not.toMatch(/refusing to gate against an unverified reference/);
    } finally {
      await new Promise<void>((done) => server.close(() => done()));
    }
  });

  // --- census.sh: a CLEAN must come from a census that RAN
  //
  // It did not. With style-census.mjs absent, all three runs died on module
  // resolution, census-count.mjs read each crash log as "0 0 0", and this gate
  // printed "Phase 3 CLEAN" and exited 0. The first case below is the load
  // bearing one: it is the only one that proves the guards can still say yes,
  // and a guard proven only to refuse is not proven.

  it("census.sh reports CLEAN when the census ran and found nothing", async () => {
    const cwd = await install();
    const skill = await stubCensusSkill();
    const { code, out } = await runIn(cwd, "bash", ["matching/census.sh"], {
      MATCHING_SKILL_DIR: skill,
      STUB_CENSUS_MODE: "clean",
    });
    expect(out).toMatch(/Phase 3 CLEAN/);
    // the count of runs the green is made of, so a green over nothing reads
    // differently from a green over the matrix
    expect(out).toMatch(/3 censused run\(s\) over 1 page\(s\)/);
    expect(code).toBe(0);
  });

  it("census.sh honours matching/PAUSED: exit 0, and no census is spawned (#735)", async () => {
    // next.mjs and strikes.mjs both exit 0 on the switch as their first act;
    // census.sh read it never, so a paused site would spend every browser pair
    // against the live reference. The proof is the artefact a census leaves:
    // with PAUSED present, no census-<page>-<vw>.log may exist afterwards.
    const cwd = await install();
    const skill = await stubCensusSkill();
    await writeFile(join(cwd, "matching/PAUSED"), "paused by test\n", "utf-8");
    const { code, out } = await runIn(cwd, "bash", ["matching/census.sh"], {
      MATCHING_SKILL_DIR: skill,
      STUB_CENSUS_MODE: "clean",
    });
    expect(out).toMatch(/MATCHING PAUSED/);
    expect(out).toMatch(/paused by test/);
    expect(out).not.toMatch(/Phase 3/);
    expect(await exists(cwd, "matching/census-home-1440.log")).toBe(false);
    expect(code).toBe(0);
  });

  it("census.sh still fails on the mismatches a completed census found", async () => {
    const cwd = await install();
    const skill = await stubCensusSkill();
    const { code, out } = await runIn(cwd, "bash", ["matching/census.sh"], {
      MATCHING_SKILL_DIR: skill,
      STUB_CENSUS_MODE: "dirty",
    });
    expect(out).toMatch(/3 type mismatch\(es\) remain/);
    expect(code).toBe(1);
    expect(out).not.toMatch(/Phase 3 CLEAN|CENSUS INCOMPLETE/);
  });

  it("census.sh refuses when every run died — the green this guard exists for", async () => {
    const cwd = await install();
    const skill = await stubCensusSkill();
    const { code, out } = await runIn(cwd, "bash", ["matching/census.sh"], {
      MATCHING_SKILL_DIR: skill,
      STUB_CENSUS_MODE: "crash",
    });
    expect(out).toMatch(/CENSUS INCOMPLETE — 3 of 3 run\(s\) produced no usable census/);
    expect(code).toBe(2);
    expect(out).not.toMatch(/Phase 3 CLEAN/);
  });

  it("census.sh refuses two pages that rendered no text — they agree perfectly", async () => {
    const cwd = await install();
    const skill = await stubCensusSkill();
    const { code, out } = await runIn(cwd, "bash", ["matching/census.sh"], {
      MATCHING_SKILL_DIR: skill,
      STUB_CENSUS_MODE: "blank",
    });
    expect(out).toMatch(/CENSUS INCOMPLETE — 3 of 3 run\(s\) produced no usable census/);
    expect(code).toBe(2);
    expect(out).not.toMatch(/Phase 3 CLEAN/);
  });

  it("census.sh refuses when style-census.mjs is not installed at all", async () => {
    const cwd = await install();
    const empty = await mkdtemp(join(tmpdir(), "match-noskill-"));
    const { code, out } = await runIn(cwd, "bash", ["matching/census.sh"], {
      MATCHING_SKILL_DIR: empty,
    });
    expect(out).toMatch(/no style-census at .*style-census\.mjs/);
    expect(code).toBe(2);
    // THAT refusal: the existence probe, before a single run was spent. Every
    // guard in this file exits 2, so a case that asserted only the code would
    // pass with the probe deleted.
    expect(out).not.toMatch(/Phase 3 CLEAN/);
    expect(out).not.toMatch(/did not answer with a style-census/);
    expect(out).not.toMatch(/CENSUS INCOMPLETE/);
  });

  it("census.sh refuses a style-census that will not answer its usage banner", async () => {
    const cwd = await install();
    const mute = await mkdtemp(join(tmpdir(), "match-mute-"));
    await writeFile(join(mute, "style-census.mjs"), "process.exit(0);\n", "utf-8");
    const { code, out } = await runIn(cwd, "bash", ["matching/census.sh"], {
      MATCHING_SKILL_DIR: mute,
    });
    expect(out).toMatch(/did not answer with a style-census --ref\/--cand\/--vw usage/);
    expect(code).toBe(2);
    expect(out).not.toMatch(/Phase 3 CLEAN/);
    // the preflight caught it, so no run was spent on it
    expect(out).not.toMatch(/CENSUS INCOMPLETE/);
  });

  it("census.sh refuses a page name that matches nothing, and names the vocabulary", async () => {
    const cwd = await install();
    const skill = await stubCensusSkill();
    const { code, out } = await runIn(cwd, "bash", ["matching/census.sh", "hom"], {
      MATCHING_SKILL_DIR: skill,
      STUB_CENSUS_MODE: "clean",
    });
    expect(out).toMatch(/"hom" matches no page — refusing to report CLEAN/);
    expect(out).toMatch(/known pages: home/);
    expect(code).toBe(2);
    expect(out).not.toMatch(/Phase 3 CLEAN/);
  });

  it("census-count.mjs refuses a log it cannot read rather than counting it as zero", async () => {
    const cwd = await install();
    const { code, out } = await runIn(cwd, "node", [
      "matching/census-count.mjs",
      "matching/census-home-1440.log",
    ]);
    expect(out).toMatch(/cannot read .*census-home-1440\.log/);
    expect(out).not.toMatch(/^0 0 0$/m);
    expect(code).toBe(2);
  });

  // --- GUARD 2c: the count reported is the count the census MEASURED
  //
  // The guards above all ask "did a census RUN?" and then report whatever
  // census-count.mjs read out of the log, without ever comparing the two. That
  // left the same false green one step along: a COMPLETE census whose counts
  // line says `mismatches: 3`, whose `y=` rows carry one leading space instead
  // of two, was reported as 0 and this gate printed "Phase 3 CLEAN", exit 0
  // (measured 2026-09-09). The printer is versioned in the SKILL and the parser
  // is copied into every site, so neither repo has to change for them to drift.

  it("census.sh refuses a census whose counts line contradicts the rows it read", async () => {
    const cwd = await install();
    const skill = await stubCensusSkill();
    const { code, out } = await runIn(cwd, "bash", ["matching/census.sh"], {
      MATCHING_SKILL_DIR: skill,
      STUB_CENSUS_MODE: "drift",
    });
    // both numbers, so the reader can see WHICH side to go and look at
    expect(out).toMatch(/reports mismatches: 3 ambiguous: 0, but/);
    expect(out).toMatch(/census-count\.mjs read 0 mismatch row\(s\) and 0 ambiguous/);
    expect(out).toMatch(/CENSUS INCOMPLETE — 3 of 3 run\(s\) produced no usable census/);
    expect(code).toBe(2);
    expect(out).not.toMatch(/Phase 3 CLEAN/);
  });

  it("census.sh refuses a log reporting ambiguous rows its reader did not find", async () => {
    const cwd = await install();
    const skill = await stubCensusSkill();
    const { code, out } = await runIn(cwd, "bash", ["matching/census.sh"], {
      MATCHING_SKILL_DIR: skill,
      STUB_CENSUS_MODE: "ambdrift",
    });
    // mismatches agree at 0 here, so only the ambiguous leg can refuse this one
    expect(out).toMatch(/reports mismatches: 0 ambiguous: 5, but/);
    expect(code).toBe(2);
    expect(out).not.toMatch(/Phase 3 CLEAN/);
  });

  it("census.sh counts a truncated print rather than calling it drift", async () => {
    const cwd = await install();
    const skill = await stubCensusSkill();
    const { code, out } = await runIn(cwd, "bash", ["matching/census.sh"], {
      MATCHING_SKILL_DIR: skill,
      STUB_CENSUS_MODE: "truncated",
    });
    // style-census prints at most 100 rows and states the remainder on its own
    // line, so 100 read + 37 more == the 137 reported. The GRANT leg: without
    // it GUARD 2c would refuse every census over 100 mismatches, which is a
    // count it CAN honestly report.
    expect(out).toMatch(/300 type mismatch\(es\) remain/);
    expect(code).toBe(1);
    expect(out).not.toMatch(/CENSUS INCOMPLETE|Phase 3 CLEAN/);
  });

  it("census.sh refuses runs whose header does not carry the viewport asked for", async () => {
    const cwd = await install();
    const skill = await stubCensusSkill();
    const { code, out } = await runIn(cwd, "bash", ["matching/census.sh"], {
      MATCHING_SKILL_DIR: skill,
      STUB_CENSUS_MODE: "novw",
    });
    // 1440 is honest; 834 and 390 got the 1440 census under their own names,
    // which is the failure a presence-only check cannot see
    expect(out).toMatch(/CENSUS INCOMPLETE — 2 of 3 run\(s\) produced no usable census/);
    expect(code).toBe(2);
    expect(out).not.toMatch(/Phase 3 CLEAN/);
  });

  it("census.sh refuses when census-count.mjs dies instead of returning counts", async () => {
    const cwd = await install();
    const skill = await stubCensusSkill();
    // census-deviations.mjs is SITE-owned: a site editing its own ledger into a
    // syntax error takes census-count.mjs down with it, and it then prints
    // nothing at all — which bash reads as zero.
    await writeFile(
      join(cwd, "matching/census-deviations.mjs"),
      "export const DECLARED = [\n",
      "utf-8",
    );
    const { code, out } = await runIn(cwd, "bash", ["matching/census.sh"], {
      MATCHING_SKILL_DIR: skill,
      STUB_CENSUS_MODE: "clean",
    });
    expect(out).toMatch(/census-count\.mjs did not return three counts for/);
    expect(code).toBe(2);
    expect(out).not.toMatch(/Phase 3 CLEAN/);
  });

  it("census.sh refuses an empty page table rather than reporting CLEAN over nothing", async () => {
    const cwd = await install();
    const skill = await stubCensusSkill();
    await patchHarness(cwd, { pages: {} });
    const { code, out } = await runIn(cwd, "bash", ["matching/census.sh"], {
      MATCHING_SKILL_DIR: skill,
      STUB_CENSUS_MODE: "clean",
    });
    expect(out).toMatch(/the page table is empty — refusing to report CLEAN/);
    expect(code).toBe(2);
    expect(out).not.toMatch(/Phase 3 CLEAN/);
  });

  it("ships Markdown stubs that are already prettier-clean", async () => {
    const cwd = await install();
    const prettier = await import("prettier");
    // These three ARE handed to the site's prettier on install (they are site
    // records). They are still authored clean because a site with no usable
    // prettier gets the flagged degraded path and writes them unformatted, and
    // because they stay inside that site's own `prettier --check .` forever
    // after — an unformatted stub turns the first `pnpm verify` red either way.
    for (const rel of [
      "matching/spec-sections/_chrome.md",
      "matching/spec-sections/_header.md",
      "matching/LEDGER.md",
    ]) {
      expect(
        await prettier.check(await readFile(join(cwd, rel), "utf-8"), { parser: "markdown" }),
        `${rel} is not prettier-clean`,
      ).toBe(true);
    }
  });

  // --- git must actually TAKE the install, not merely not-error on `git add -A`
  //     (blocker on #733: a site that already ignores a harness path got
  //     "applied" with nothing in the commit).

  /** A site whose committed .gitignore is exactly `body`. */
  async function siteIgnoring(body: string): Promise<string> {
    const cwd = await copyFixtureToTmp(pristine);
    await seed(cwd, ".gitignore", body);
    return cwd;
  }

  const headTree = (cwd: string): string[] =>
    execFileSync("git", ["ls-tree", "-r", "-z", "--name-only", "HEAD"], {
      cwd,
      encoding: "utf-8",
    })
      .split("\0")
      .filter(Boolean);

  const gitOut = (cwd: string, args: string[]): string =>
    execFileSync("git", args, { cwd, encoding: "utf-8" }).trim();

  it("every installed path is in HEAD's tree after a clean install (the guard GRANTS)", async () => {
    const cwd = await install();
    const tree = headTree(cwd);
    // Positive half. Without this, a typo in the manifest would make the guard
    // refuse EVERY install and the refusal tests below would still be green.
    for (const rel of MATCH_HARNESS_INSTALLED_PATHS) expect(tree).toContain(rel);
    expect(MATCH_HARNESS_INSTALLED_PATHS).toHaveLength(MATCH_HARNESS_FILES.length + 3);
  });

  it("refuses when the site already ignores matching/, and names the rule", async () => {
    const cwd = await siteIgnoring("node_modules/\nmatching/\n");
    const result = await matchHarness(
      { path: cwd },
      { ref: "https://ref.test" },
      { spawn: noopSpawn },
    );
    expect(result.status).toBe("failed");
    expect(result.notes).toContain("matching/gate.sh");
    expect(result.notes).toContain("matching/harness.json");
    expect(result.notes).toContain(".gitignore:2:matching/");
    // ...and the refusal is TRUE: HEAD really does not carry them.
    expect(headTree(cwd)).not.toContain("matching/gate.sh");
    // The operator is left exactly where they started.
    expect(gitOut(cwd, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("main");
    expect(gitOut(cwd, ["status", "--porcelain"])).toBe("");
    expect(await exists(cwd, "matching")).toBe(false);
  });

  it("refuses for a shadowed src/ path too — the class is any pattern, not matching/", async () => {
    const cwd = await siteIgnoring("node_modules/\nsrc/lib/site-pages.js\n");
    const result = await matchHarness(
      { path: cwd },
      { ref: "https://ref.test" },
      { spawn: noopSpawn },
    );
    expect(result.status).toBe("failed");
    expect(result.notes).toContain("src/lib/site-pages.js");
    expect(result.notes).toContain(".gitignore:2:src/lib/site-pages.js");
    expect(result.notes).not.toContain("matching/gate.sh");
  });

  it("refuses when the files are ALREADY on disk and ignored — nothing is written this run", async () => {
    // The state an operator reaches by hand-copying a harness from another site
    // (which is how this one arrived at beachfront-dentistry). Every matching/
    // path is byte-correct on disk, so planFileWrite returns "skip" and the run
    // WRITES none of them. A check over this run's writes finds nothing missing
    // and reports "applied" over a commit that contains none of them.
    const donor = await install();
    const cwd = await siteIgnoring("node_modules/\nmatching/\n");
    const seeded = MATCH_HARNESS_FILES.filter((f) => f.rel.startsWith("matching/"));
    for (const f of seeded) {
      await mkdir(dirname(join(cwd, f.rel)), { recursive: true });
      await writeFile(join(cwd, f.rel), await read(donor, f.rel), "utf-8");
    }
    // Ignored, so the tree is still clean and the recipe will run.
    expect(gitOut(cwd, ["status", "--porcelain"])).toBe("");

    const result = await matchHarness(
      { path: cwd },
      { ref: "https://ref.test" },
      { spawn: noopSpawn },
    );
    expect(result.status).toBe("failed");
    expect(result.notes).toContain("matching/gate.sh");
    expect(result.notes).toContain("matching/harness.json");
    // The recipe did not write them, so it must not delete them either.
    expect(await exists(cwd, "matching/gate.sh")).toBe(true);
  });

  it("still refuses on a re-run — the check is the manifest, not this run's writes", async () => {
    const cwd = await siteIgnoring("node_modules/\nmatching/\n");
    const first = await matchHarness(
      { path: cwd },
      { ref: "https://ref.test" },
      { spawn: noopSpawn },
    );
    expect(first.status).toBe("failed");
    // Second run over the same unfixed site. A check over the paths WRITTEN
    // this run would pass here and report "applied" over the same half-install.
    const second = await matchHarness(
      { path: cwd },
      { ref: "https://ref.test" },
      { spawn: noopSpawn },
    );
    expect(second.status).toBe("failed");
    expect(second.notes).toContain("matching/gate.sh");
  });

  it("installs for real once the ignore rule is gone", async () => {
    const cwd = await siteIgnoring("node_modules/\nmatching/\n");
    expect(
      (await matchHarness({ path: cwd }, { ref: "https://ref.test" }, { spawn: noopSpawn })).status,
    ).toBe("failed");
    await seed(cwd, ".gitignore", "node_modules/\n");
    const again = await matchHarness(
      { path: cwd },
      { ref: "https://ref.test" },
      { spawn: noopSpawn },
    );
    expect(again.status).toBe("applied");
    const tree = headTree(cwd);
    for (const rel of MATCH_HARNESS_INSTALLED_PATHS) expect(tree).toContain(rel);
  });

  it("a refused run leaves the checkout byte-identical to how it found it", async () => {
    const cwd = await siteIgnoring("node_modules/\n*.md\n");
    const snap = () =>
      execFileSync(
        "bash",
        ["-c", `find . -path ./.git -prune -o -type f -print | LC_ALL=C sort | xargs shasum`],
        { cwd, encoding: "utf-8" },
      );
    const start = snap();
    const result = await matchHarness(
      { path: cwd },
      { ref: "https://ref.test" },
      { spawn: noopSpawn },
    );
    // *.md shadows CLAUDE.md and matching/spec-sections/*.md — the block's
    // `!matching/*.md` does not reach a nested path, and nothing re-includes
    // CLAUDE.md at all.
    expect(result.status).toBe("failed");
    expect(result.notes).toContain("CLAUDE.md");
    expect(result.notes).toContain("matching/spec-sections/_chrome.md");
    expect(snap()).toBe(start);
    expect(gitOut(cwd, ["status", "--porcelain"])).toBe("");
  });

  it("a site-wide *.sh / *.mjs ignore is NOT the defect — the block re-includes them", async () => {
    // Verified against git: the recipe appends `!matching/*.sh` / `!matching/*.mjs`
    // AFTER the site's rule and the parent directory is not excluded, so these
    // install for real. A pre-WRITE ignore check would refuse both.
    for (const rule of ["*.sh", "*.mjs"]) {
      const cwd = await siteIgnoring(`node_modules/\n${rule}\n`);
      const result = await matchHarness(
        { path: cwd },
        { ref: "https://ref.test" },
        { spawn: noopSpawn },
      );
      expect([rule, result.status]).toEqual([rule, "applied"]);
      const tree = headTree(cwd);
      for (const rel of MATCH_HARNESS_INSTALLED_PATHS)
        expect([rule, rel, tree.includes(rel)]).toEqual([rule, rel, true]);
    }
  });
});

// --- #739: a marked block on a site that ALREADY carries one
//
// `mergeBlock` returned null the instant the marker was present, so the block's
// CONTENTS could never change on a site that had already installed. That is not
// merely stale prose. The .gitignore block is a NEGATED WHITELIST over
// `matching/*`, so any harness file at a path it does not re-include is absent
// from the commit — which makes `pathsMissingFromHead` refuse the whole install
// and revert it. The remedy, widening the whitelist, was the exact thing the
// marker check made unreachable. 0.95.0 is published and one site has already
// installed a v1 block, so preventing this for FRESH installs would have fixed
// nothing: the recovery path for an un-terminated v1 region is the point.

/** A plausible PREVIOUS render of the .prettierignore block: the shipped one
 *  with the harness.json entry under a different name. Deliberately neither a
 *  sub- nor a super-string of the current block — a superstring would be read
 *  as "the current block, followed by the site's own tail", which is a
 *  different case with a different correct answer. */
const PRETTIERIGNORE_V1 = PRETTIERIGNORE_BLOCK.replace(
  "matching/harness.json\n",
  "matching/harness-config.json\n",
);

/** What `mergeGitignore` (sync-configs) appends AFTER this recipe's block, into
 *  both .gitignore and .prettierignore. The region must therefore never be
 *  assumed to run to end-of-file: 29 Navy happens to have nothing after its
 *  blocks, which is exactly the accident that makes that rule look safe. */
const SYNC_CONFIGS_TAIL = "# canonical entries from @reddoorla/maintenance sync-configs\ndist/\n";

/** The shape 0.95.0 shipped: a start marker, a body, and nothing at all to say
 *  where the body ends. */
const v1Region = (marker: string, body: string) => `${marker}\n${body}`;

/** The shape this version ships, and the only shape it can update in place. */
const region = (marker: string, body: string, end: string) => `${marker}\n${body}\n${end}\n`;

describe("a marked block on a site that already carries one (#739)", () => {
  it("widens a pristine v1 block on an already-installed site, and touches nothing else in the file", async () => {
    expect(PRETTIERIGNORE_V1).not.toBe(PRETTIERIGNORE_BLOCK); // the v1 render really did differ

    const seeded =
      "pnpm-lock.yaml\n\n" + v1Region(PRETTIERIGNORE_MARKER, PRETTIERIGNORE_V1) + SYNC_CONFIGS_TAIL;
    const expected =
      "pnpm-lock.yaml\n\n" +
      region(PRETTIERIGNORE_MARKER, PRETTIERIGNORE_BLOCK, PRETTIERIGNORE_END_MARKER) +
      SYNC_CONFIGS_TAIL;

    // The plan, and the exact bytes it would write.
    expect(
      planBlockWrite(
        seeded,
        PRETTIERIGNORE_MARKER,
        PRETTIERIGNORE_END_MARKER,
        PRETTIERIGNORE_BLOCK,
        [PRETTIERIGNORE_V1],
      ),
    ).toEqual({ action: "replace", content: expected });

    // And the same seed through the recipe, end to end.
    const cwd = await copyFixtureToTmp(pristine);
    await seed(cwd, ".prettierignore", seeded);
    const result = await matchHarness(
      { path: cwd },
      { ref: "https://ref.test" },
      { spawn: noopSpawn, blockPrevious: { ".prettierignore": [PRETTIERIGNORE_V1] } },
    );
    expect(result.status).toBe("applied");

    const after = await read(cwd, ".prettierignore");
    // Whole-file equality, not toContain: an offset bug that ate a byte on
    // either side of the region would satisfy every containment assertion.
    expect(after).toBe(expected);
    // The widened entry landed, the v1 spelling is gone, and the site's own
    // tail — which a "the marker runs to EOF" rule would have eaten — survives.
    expect(after).toContain("\nmatching/harness.json\n");
    expect(after).not.toContain("matching/harness-config.json");
    expect(after).toContain(SYNC_CONFIGS_TAIL);
    expect(after.startsWith("pnpm-lock.yaml\n")).toBe(true);
    expect(occurrences(after, PRETTIERIGNORE_MARKER)).toBe(1);
    expect(result.notes).toContain(".prettierignore");
    expect(result.notes).toContain("upgraded from a previous version");
  });

  it("leaves a hand-edited v1 block exactly as it found it, and says so", async () => {
    // An edit INSIDE the region. Text appended AFTER the shipped bytes is the
    // site's own tail and is legitimately preserved, so it would prove nothing.
    const handEdited = PRETTIERIGNORE_V1.replace("matching/*.sh\n", "");
    expect(handEdited).not.toBe(PRETTIERIGNORE_V1);
    const seeded = v1Region(PRETTIERIGNORE_MARKER, handEdited);

    const cwd = await copyFixtureToTmp(pristine);
    await seed(cwd, ".prettierignore", seeded);
    const result = await matchHarness(
      { path: cwd },
      { ref: "https://ref.test" },
      { spawn: noopSpawn, blockPrevious: { ".prettierignore": [PRETTIERIGNORE_V1] } },
    );
    expect(result.status).toBe("applied"); // the other 16 files still install

    const after = await read(cwd, ".prettierignore");
    expect(after).toBe(seeded); // byte-for-byte as we found it
    expect(after).not.toContain(PRETTIERIGNORE_END_MARKER); // not terminated either
    expect(occurrences(after, PRETTIERIGNORE_MARKER)).toBe(1); // and no second block
    expect(result.notes).toContain(".prettierignore");
    expect(result.notes).toContain("left alone");
    expect(result.notes).not.toContain(".prettierignore's match-harness block upgraded");
  });

  // --- The state 0.95.1 LEAVES every site in.
  //
  // Every case above seeds a v1 region: a marker with no terminator. That is
  // the shape 0.95.0 shipped and the shape 0.95.1 exists to migrate away from.
  // Once it has run the fleet, the v1 recovery loop at the bottom of
  // planBlockWrite is dead on every site, and the marker-AND-terminator branch
  // is the ONLY path left — so the next version's ability to correct anything
  // at all rests entirely on these two arms.

  it("a terminated region carrying a previous release is upgraded in place, tail intact", async () => {
    const seeded =
      "pnpm-lock.yaml\n\n" +
      region(PRETTIERIGNORE_MARKER, PRETTIERIGNORE_V1, PRETTIERIGNORE_END_MARKER) +
      SYNC_CONFIGS_TAIL;
    const expected =
      "pnpm-lock.yaml\n\n" +
      region(PRETTIERIGNORE_MARKER, PRETTIERIGNORE_BLOCK, PRETTIERIGNORE_END_MARKER) +
      SYNC_CONFIGS_TAIL;
    // This is what makes it a different case from every test above it.
    expect(seeded).toContain(PRETTIERIGNORE_END_MARKER);

    expect(
      planBlockWrite(
        seeded,
        PRETTIERIGNORE_MARKER,
        PRETTIERIGNORE_END_MARKER,
        PRETTIERIGNORE_BLOCK,
        [PRETTIERIGNORE_V1],
      ),
    ).toEqual({ action: "replace", content: expected });

    const cwd = await copyFixtureToTmp(pristine);
    await seed(cwd, ".prettierignore", seeded);
    const result = await matchHarness(
      { path: cwd },
      { ref: "https://ref.test" },
      { spawn: noopSpawn, blockPrevious: { ".prettierignore": [PRETTIERIGNORE_V1] } },
    );
    expect(result.status).toBe("applied");

    const after = await read(cwd, ".prettierignore");
    expect(after).toBe(expected);
    expect(occurrences(after, PRETTIERIGNORE_MARKER)).toBe(1);
    expect(occurrences(after, PRETTIERIGNORE_END_MARKER)).toBe(1);
    expect(after).toContain(SYNC_CONFIGS_TAIL);
    expect(after).not.toContain("matching/harness-config.json");
    expect(result.notes).toContain("upgraded from a previous version");
  });

  it("a terminated region that was hand-edited is left exactly as found", async () => {
    // An edit INSIDE the region, to the CURRENT block — so it matches neither
    // what we ship now nor anything we shipped before.
    const handEdited = PRETTIERIGNORE_BLOCK.replace("matching/*.sh\n", "");
    expect(handEdited).not.toBe(PRETTIERIGNORE_BLOCK);
    expect(handEdited).not.toBe(PRETTIERIGNORE_V1);
    const seeded =
      region(PRETTIERIGNORE_MARKER, handEdited, PRETTIERIGNORE_END_MARKER) + SYNC_CONFIGS_TAIL;

    expect(
      planBlockWrite(
        seeded,
        PRETTIERIGNORE_MARKER,
        PRETTIERIGNORE_END_MARKER,
        PRETTIERIGNORE_BLOCK,
        [PRETTIERIGNORE_V1],
      ),
    ).toEqual({ action: "flag" });

    const cwd = await copyFixtureToTmp(pristine);
    await seed(cwd, ".prettierignore", seeded);
    const result = await matchHarness(
      { path: cwd },
      { ref: "https://ref.test" },
      { spawn: noopSpawn, blockPrevious: { ".prettierignore": [PRETTIERIGNORE_V1] } },
    );
    expect(result.status).toBe("applied");
    expect(await read(cwd, ".prettierignore")).toBe(seeded);
    expect(result.notes).toContain(".prettierignore");
    expect(result.notes).toContain("left alone");
  });

  it("never appends a second block, on a v1 site or a fifth run", async () => {
    const cwd = await install();

    const pairs: Array<[string, string, string]> = [
      [".gitignore", GITIGNORE_MARKER, GITIGNORE_END_MARKER],
      [".prettierignore", PRETTIERIGNORE_MARKER, PRETTIERIGNORE_END_MARKER],
      ["CLAUDE.md", CLAUDE_MD_MARKER, CLAUDE_MD_END_MARKER],
    ];

    // Put all three files back into the shape 0.95.0 shipped.
    await seed(cwd, ".gitignore", v1Region(GITIGNORE_MARKER, GITIGNORE_BLOCK));
    await seed(cwd, ".prettierignore", v1Region(PRETTIERIGNORE_MARKER, PRETTIERIGNORE_BLOCK));
    await seed(cwd, "CLAUDE.md", v1Region(CLAUDE_MD_MARKER, CLAUDE_MD_BLOCK));
    for (const [rel, , end] of pairs)
      expect(await read(cwd, rel), `${rel} was seeded already terminated`).not.toContain(end);

    const migrated = await matchHarness(
      { path: cwd },
      { ref: "https://ref.test" },
      { spawn: noopSpawn },
    );
    expect(migrated.status).toBe("applied");

    for (let round = 3; round <= 5; round++) {
      for (const [rel, start, end] of pairs) {
        const text = await read(cwd, rel);
        expect(occurrences(text, start), `${rel} start markers before round ${round}`).toBe(1);
        expect(occurrences(text, end), `${rel} end markers before round ${round}`).toBe(1);
      }
      const again = await matchHarness(
        { path: cwd },
        { ref: "https://ref.test" },
        { spawn: noopSpawn },
      );
      expect(again.status, `round ${round}`).toBe("noop");
      expect(again.commits, `round ${round}`).toEqual([]);
    }

    // and the bodies came through the migration whole, not doubled
    expect(occurrences(await read(cwd, "CLAUDE.md"), "### Round protocol")).toBe(1);
    expect(occurrences(await read(cwd, ".gitignore"), "!matching/PAUSED")).toBe(1);
  });

  it("a v1 CLAUDE.md block is migrated in place, terminated, and its prose is not touched", async () => {
    const prose = "# Site rules\n\nExisting prose the site owns.\n\n";
    const cwd = await foreignPrettierSite();
    await seed(cwd, "CLAUDE.md", prose + v1Region(CLAUDE_MD_MARKER, CLAUDE_MD_BLOCK));

    // No `blockPrevious` at all — this is the 0.95.1 reality. Nothing has been
    // superseded yet, so the only thing that can recognise a v1 region is an
    // exact match against the CURRENT block, and the migration write is
    // content-neutral: three files, one line each.
    const result = await matchHarness(
      { path: cwd },
      { ref: "https://ref.test" },
      { spawn: realPrettierSpawn, resolvePrettier: async () => prettierBin },
    );
    expect(result.status).toBe("applied");
    // CLAUDE.md is the one block handed to the SITE's own prettier, so this
    // runs under a foreign config: anything that changed here, the recipe did.
    expect(await read(cwd, "CLAUDE.md")).toBe(
      prose + region(CLAUDE_MD_MARKER, CLAUDE_MD_BLOCK, CLAUDE_MD_END_MARKER),
    );
    expect(occurrences(await read(cwd, "CLAUDE.md"), "### Round protocol")).toBe(1);
    expect(result.notes).toContain("CLAUDE.md");
    expect(result.notes).toContain("terminated");

    const second = await matchHarness(
      { path: cwd },
      { ref: "https://ref.test" },
      { spawn: realPrettierSpawn, resolvePrettier: async () => prettierBin },
    );
    expect(second.status).toBe("noop");
    expect(second.notes ?? "").not.toContain("CLAUDE.md");
  });

  it("upgrades the 0.95.1 CLAUDE.md block through the SHIPPED table, in both shapes it left behind", async () => {
    // No `blockPrevious` injection: this is the table sites actually get. The
    // 0.95.1 block is the first block body ever superseded (#736), so this is
    // the first time the shipped table has had to do anything at all.
    expect(CLAUDE_MD_BLOCK_0_95_1).not.toBe(CLAUDE_MD_BLOCK);
    expect(CLAUDE_MD_BLOCK_0_95_1).not.toMatch(/census\.sh/);
    expect(CLAUDE_MD_BLOCK).toMatch(/census\.sh/);
    const prose = "# Site rules\n\nExisting prose the site owns.\n\n";

    // Shape 1 — terminated, as 0.95.1 leaves every site it has run on.
    const terminated = await copyFixtureToTmp(pristine);
    await seed(
      terminated,
      "CLAUDE.md",
      prose + region(CLAUDE_MD_MARKER, CLAUDE_MD_BLOCK_0_95_1, CLAUDE_MD_END_MARKER),
    );
    const r1 = await matchHarness(
      { path: terminated },
      { ref: "https://ref.test" },
      { spawn: noopSpawn },
    );
    expect(r1.status).toBe("applied");
    expect(await read(terminated, "CLAUDE.md")).toBe(
      prose + region(CLAUDE_MD_MARKER, CLAUDE_MD_BLOCK, CLAUDE_MD_END_MARKER),
    );
    expect(r1.notes).toContain("CLAUDE.md's match-harness block upgraded from a previous version");
    expect(r1.notes ?? "").not.toContain("left alone");

    // Shape 2 — the v1 marker-only region a 0.95.0 site still carries.
    const v1 = await copyFixtureToTmp(pristine);
    await seed(v1, "CLAUDE.md", prose + v1Region(CLAUDE_MD_MARKER, CLAUDE_MD_BLOCK_0_95_1));
    const r2 = await matchHarness({ path: v1 }, { ref: "https://ref.test" }, { spawn: noopSpawn });
    expect(r2.status).toBe("applied");
    expect(await read(v1, "CLAUDE.md")).toBe(
      prose + region(CLAUDE_MD_MARKER, CLAUDE_MD_BLOCK, CLAUDE_MD_END_MARKER),
    );
    expect(r2.notes).toContain("CLAUDE.md's match-harness block upgraded from a previous version");
  });

  it("an end marker can never be mistaken for a start marker", () => {
    const pairs: Array<[string, string, string]> = [
      ["GITIGNORE", GITIGNORE_MARKER, GITIGNORE_END_MARKER],
      ["PRETTIERIGNORE", PRETTIERIGNORE_MARKER, PRETTIERIGNORE_END_MARKER],
      ["CLAUDE_MD", CLAUDE_MD_MARKER, CLAUDE_MD_END_MARKER],
    ];
    for (const [name, start, end] of pairs) {
      expect(start.length, `${name}_MARKER is empty`).toBeGreaterThan(0);
      expect(end.length, `${name}_END_MARKER is empty`).toBeGreaterThan(0);
      // `indexOf(marker)` is what anchors the region. A terminator that
      // CONTAINED its own start marker could take that anchor, and every offset
      // after it would be measured from the wrong end of the region.
      expect(end.includes(start), `${name}_END_MARKER contains its start marker`).toBe(false);
      expect(start.includes(end), `${name}_MARKER contains its end marker`).toBe(false);
    }
    const starts = pairs.map(([, start]) => start);
    for (const [name, , end] of pairs)
      expect(starts, `${name}_END_MARKER is also somebody's start marker`).not.toContain(end);
  });

  it("a mis-anchored marker degrades to a flag, never to a destructive write", async () => {
    const seeded =
      `# do not delete the ${PRETTIERIGNORE_MARKER} block below\n\n` +
      v1Region(PRETTIERIGNORE_MARKER, PRETTIERIGNORE_BLOCK);
    const cwd = await copyFixtureToTmp(pristine);
    await seed(cwd, ".prettierignore", seeded);

    const result = await matchHarness(
      { path: cwd },
      { ref: "https://ref.test" },
      { spawn: noopSpawn },
    );
    expect(result.status).toBe("applied");
    expect(await read(cwd, ".prettierignore")).toBe(seeded);
    expect(result.notes).toContain(".prettierignore");
    expect(result.notes).toContain("left alone");
  });
});

// ---------------------------------------------------------------------------
// THE GUARDS THE HARNESS IS FOR, EXECUTED.
//
// Everything above proves the recipe wrote bytes and that three scripts refuse.
// A refusal-only suite cannot tell a working guard from a guard that refuses
// everything, and it never touches the two guards with the largest blast radius:
// the /dev/match route's production 404 and checkRef's "a 200 is not evidence".
// Each case below runs the installed artefact and pins ONE arm — with every
// other arm arranged to pass, so a green is that arm and nothing else.
// ---------------------------------------------------------------------------

/** Run `fn` against a throwaway origin. Returns whatever `fn` returns. */
async function withServer<T>(
  handler: (req: unknown, res: ServerResponse) => void,
  fn: (origin: string) => Promise<T>,
): Promise<T> {
  const server = createServer(handler as never);
  try {
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const { port } = server.address() as AddressInfo;
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((done) => server.close(() => done()));
  }
}

const html = (
  res: ServerResponse,
  status: number,
  body: string,
  headers: Record<string, string> = {},
) => {
  res.writeHead(status, { "content-type": "text/html", ...headers });
  res.end(body);
};

/**
 * Execute the INSTALLED `/dev/match/[uid]` route's `load` with a chosen `dev`.
 *
 * The route file is NOT rewritten — Node strips its two type annotations
 * natively, and what runs is the byte-for-byte template the recipe wrote. Only
 * its three bare specifiers are supplied, as tiny packages under the site's own
 * node_modules: `$app/environment` (the switch under test), `@sveltejs/kit` (an
 * `error` that throws what SvelteKit's throws), and `$lib/site-pages.js` (a
 * re-export of the site's real file).
 */
type LoadOutcome = {
  ok: boolean;
  data?: { uid: string; slices: Array<Record<string, unknown>> };
  status?: number;
  body?: { message?: string };
  message?: string;
};

async function loadDevMatch(
  cwd: string,
  opts: { dev: boolean; uid: string; sitePages?: string },
): Promise<LoadOutcome> {
  const nm = join(cwd, "node_modules");
  const put = async (rel: string, body: string): Promise<void> => {
    await mkdir(dirname(join(nm, rel)), { recursive: true });
    await writeFile(join(nm, rel), body, "utf-8");
  };
  await put(
    "$app/package.json",
    JSON.stringify({
      name: "$app",
      type: "module",
      // Both names: kit 2's `$app/environment`, and kit 3's `$app/env`, which
      // the recipe writes on a kit 3 site (#1566).
      exports: { "./environment": "./environment.js", "./env": "./environment.js" },
    }),
  );
  await put("$app/environment.js", 'export const dev = process.env.MATCH_PROBE_DEV === "1";\n');
  await put(
    "$lib/package.json",
    JSON.stringify({
      name: "$lib",
      type: "module",
      exports: { "./site-pages.js": "./site-pages.js" },
    }),
  );
  await put("$lib/site-pages.js", 'export * from "../../src/lib/site-pages.js";\n');
  await put(
    "@sveltejs/kit/package.json",
    JSON.stringify({ name: "@sveltejs/kit", type: "module", exports: { ".": "./index.js" } }),
  );
  await put(
    "@sveltejs/kit/index.js",
    `export function error(status, body) {
  const e = new Error(typeof body === "string" ? body : (body?.message ?? String(status)));
  e.status = status;
  e.body = body;
  e.name = "HttpError";
  throw e;
}
`,
  );
  if (opts.sitePages !== undefined)
    await writeFile(join(cwd, "src/lib/site-pages.js"), opts.sitePages, "utf-8");
  await writeFile(
    join(cwd, "probe-load.mjs"),
    `const mod = await import("./src/routes/dev/match/[uid]/+page.server.ts");
try {
  console.log(JSON.stringify({ ok: true, data: await mod.load({ params: { uid: process.argv[2] } }) }));
} catch (e) {
  console.log(JSON.stringify({ ok: false, status: e.status, body: e.body, message: e.message }));
}
`,
    "utf-8",
  );
  const { code, out } = await runIn(cwd, "node", ["probe-load.mjs", opts.uid], {
    MATCH_PROBE_DEV: opts.dev ? "1" : "0",
  });
  expect(code, `the route probe did not run: ${out}`).toBe(0);
  return JSON.parse(out) as LoadOutcome;
}

/** One page assembly, so `dev === true` has something real to return. */
const ONE_PAGE = `export const lang = "en-us";
export function documents(img) {
  return [
    {
      type: "page",
      uid: "home",
      title: "Home",
      data: {
        slices: [
          {
            slice_type: "hero",
            variation: "default",
            primary: { image: img("https://example.test/hero.jpg") },
          },
        ],
      },
    },
  ];
}
`;

/** A fixture rigged to blow up the instant it is read, so "the guard ran FIRST"
 *  becomes measurable rather than merely asserted in a test name. */
const EXPLODING_PAGES = `export const lang = "en-us";
export function documents() {
  throw new Error("FIXTURE READ — the guard did not run first");
}
`;

describe("the installed /dev/match route's production guard", () => {
  it("404s with the guard's OWN message when dev is false, before any fixture is read", async () => {
    const cwd = await install();
    const out = await loadDevMatch(cwd, { dev: false, uid: "home", sitePages: ONE_PAGE });

    expect(out.ok).toBe(false);
    expect(out.status).toBe(404);
    expect(out.body?.message).toBe("Not found");
    // THE POINT. The site-pages fixture above HAS a "home" assembly, so a route
    // that reached line 2 would have returned it. And the route's own
    // not-found — "no assembly for" — is a different 404 that the launch
    // recipe's dev-guard step explicitly refuses to accept as evidence of this
    // guard (see tests/recipes/launch.test.ts). Matching only "404" would pass
    // on either.
    expect(out.body?.message).not.toMatch(/no assembly for/);
  });

  it("reads no fixture at all when dev is false — the guard is the FIRST statement", async () => {
    const cwd = await install();
    const out = await loadDevMatch(cwd, { dev: false, uid: "home", sitePages: EXPLODING_PAGES });

    // The case above names an ORDER and cannot see one: moving the guard below
    // `const docs = documents(devImg)` leaves it green, because the message is
    // the same either way. Here the fixture throws the moment it is read, so a
    // guard that ran second surfaces the fixture's error instead of the 404 —
    // which is what the template's own "FIRST statement" comment claims.
    expect(out.status).toBe(404);
    expect(out.body?.message).toBe("Not found");
    expect(out.message ?? "").not.toMatch(/FIXTURE READ/);
  });

  it("serves the site's assembly when dev is true — the guard is a switch, not a wall", async () => {
    const cwd = await install();
    const out = await loadDevMatch(cwd, { dev: true, uid: "home", sitePages: ONE_PAGE });

    expect(out.ok, `expected a render, got ${JSON.stringify(out)}`).toBe(true);
    expect(out.data?.uid).toBe("home");
    expect(out.data?.slices).toHaveLength(1);
    // The route's own image resolver reached the document builder: `devImg`
    // hands slices a `{url, dimensions}` rather than the seed's asset id.
    const image = (out.data?.slices[0] as { primary: { image: Record<string, unknown> } }).primary
      .image;
    expect(image.url).toBe("https://example.test/hero.jpg");
    expect(image.dimensions).toEqual({ width: 1600, height: 1067 });
  });

  it("404s in dev for a uid the site has no assembly for, and names the ones it has", async () => {
    const cwd = await install();
    const out = await loadDevMatch(cwd, { dev: true, uid: "nope", sitePages: ONE_PAGE });
    expect(out.status).toBe(404);
    // Prefixed with the machine tell the launch recipe's dev-guard denies on
    // (#719); the prose after it is free to change.
    expect(out.body?.message).toBe(`${UNGUARDED_TWIN_TELL}: no assembly for "nope" (have: home)`);
  });
});

/**
 * svelte-check cannot resolve `$app/environment` on SvelteKit 3, and kit 2 has
 * no `$app/env`, so the route's one `dev` import has to follow the site's
 * DECLARED kit major (#1566), read the way sync-configs reads it. A spec the
 * recipe cannot read, or no kit at all, keeps today's kit 2 output.
 */
const ROUTE_SERVER = "src/routes/dev/match/[uid]/+page.server.ts";
const KIT2_IMPORT = 'import { dev } from "$app/environment";';
const KIT3_IMPORT = 'import { dev } from "$app/env";';
const shippedRoute = () => MATCH_HARNESS_FILES.find((f) => f.rel === ROUTE_SERVER)!.template;

/** A pristine copy whose package.json declares `@sveltejs/kit` as `spec`, or
 *  declares no kit at all when `spec` is null. */
async function siteOnKit(spec: string | null): Promise<string> {
  return copyFixtureToTmp(pristine, async (dir) => {
    const path = join(dir, "package.json");
    const pkg = JSON.parse(await readFile(path, "utf-8")) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    delete pkg.dependencies?.["@sveltejs/kit"];
    delete pkg.devDependencies?.["@sveltejs/kit"];
    if (spec !== null) pkg.devDependencies = { ...pkg.devDependencies, "@sveltejs/kit": spec };
    await writeFile(path, JSON.stringify(pkg, null, 2) + "\n", "utf-8");
  });
}

async function installOnKit(spec: string | null) {
  const cwd = await siteOnKit(spec);
  const result = await matchHarness(
    { path: cwd },
    { ref: "https://ref.test" },
    { spawn: noopSpawn },
  );
  expect(result.status).toBe("applied");
  return { cwd, result, route: await read(cwd, ROUTE_SERVER) };
}

describe("the /dev/match route imports `dev` from the site's kit major (#1566)", () => {
  it("the shipped template carries the kit 2 import exactly once (the precondition)", () => {
    expect(occurrences(shippedRoute(), KIT2_IMPORT)).toBe(1);
    expect(shippedRoute()).not.toContain('"$app/env"');
  });

  it("writes `$app/env` on a kit 3 site, and changes nothing else", async () => {
    const { route } = await installOnKit("^3.0.0");
    expect(route).toContain(KIT3_IMPORT);
    expect(route).not.toContain('"$app/environment"');
    expect(route).toBe(shippedRoute().replace(KIT2_IMPORT, KIT3_IMPORT));
  });

  it("reads a union as its highest major, as sync-configs does", async () => {
    const { route } = await installOnKit("^2.61.1 || ^3.0.0");
    expect(route).toContain(KIT3_IMPORT);
  });

  it("keeps `$app/environment` on a kit 2 site, byte-identical to the shipped template", async () => {
    const { route } = await installOnKit("^2.61.1");
    expect(route).toBe(shippedRoute());
  });

  it("keeps `$app/environment` when the site declares no kit", async () => {
    const { route } = await installOnKit(null);
    expect(route).toBe(shippedRoute());
  });

  it("keeps `$app/environment` on a spec it cannot read, and says so", async () => {
    const { cwd, route, result } = await installOnKit("catalog:");
    expect(route).toBe(shippedRoute());
    expect(result.notes).toMatch(/cannot read.*\$app\/environment/s);
    // Said on the run that writes the route, not on every re-run after.
    const again = await matchHarness(
      { path: cwd },
      { ref: "https://ref.test" },
      { spawn: noopSpawn },
    );
    expect(again.notes ?? "").not.toMatch(/cannot read/);
  });

  it("writes `$app/env` on a kit major above 3", async () => {
    const { route } = await installOnKit("^4.0.0");
    expect(route).toBe(shippedRoute().replace(KIT2_IMPORT, KIT3_IMPORT));
  });

  /** The note, as ONE entry: the CLI joins notes with "; ". */
  const kitNote = (notes: string | undefined) =>
    (notes ?? "").split("; ").find((n) => n.includes("cannot read"));
  /** Run the recipe on a `catalog:` site whose route is `body`. */
  async function unreadableWith(body: string) {
    const cwd = await siteOnKit("catalog:");
    await seed(cwd, ROUTE_SERVER, body);
    const result = await matchHarness(
      { path: cwd },
      { ref: "https://ref.test" },
      { spawn: noopSpawn },
    );
    return { cwd, result, route: await read(cwd, ROUTE_SERVER) };
  }

  it("the unreadable-spec note is one note, and quotes the spec", async () => {
    const { result } = await installOnKit("catalog:");
    const note = kitNote(result.notes);
    expect(note).toContain('"catalog:"');
    expect(note).toMatch(/by hand to exactly import \{ dev \} from "\$app\/env";$/);
  });

  it("on an unreadable spec, a route the user switched to `$app/env` as told is left alone, unflagged", async () => {
    const { cwd } = await installOnKit("catalog:");
    const kit3 = shippedRoute().replace(KIT2_IMPORT, KIT3_IMPORT);
    await seed(cwd, ROUTE_SERVER, kit3);
    const again = await matchHarness(
      { path: cwd },
      { ref: "https://ref.test" },
      { spawn: noopSpawn },
    );
    expect(await read(cwd, ROUTE_SERVER)).toBe(kit3);
    expect(again.notes ?? "").not.toContain(ROUTE_SERVER);
  });

  it("on an unreadable spec, the kit 3 render of a previous body upgrades to the current kit 3 render", async () => {
    const prev = MATCH_HARNESS_PREVIOUS[ROUTE_SERVER]![0]!;
    const { result, route } = await unreadableWith(prev.replace(KIT2_IMPORT, KIT3_IMPORT));
    expect(route).toBe(shippedRoute().replace(KIT2_IMPORT, KIT3_IMPORT));
    expect(result.notes).toContain(`${ROUTE_SERVER} upgraded from a previous version`);
    expect(result.notes ?? "").not.toContain(`${ROUTE_SERVER} differs`);
    expect(kitNote(result.notes)).toBeUndefined();
  });

  it("on an unreadable spec, a previous kit 2 body upgrades to kit 2, with the note", async () => {
    const { result, route } = await unreadableWith(MATCH_HARNESS_PREVIOUS[ROUTE_SERVER]![0]!);
    expect(route).toBe(shippedRoute());
    expect(result.notes).toContain(`${ROUTE_SERVER} upgraded from a previous version`);
    expect(kitNote(result.notes)).toBeDefined();
  });

  it("on an unreadable spec, a hand-edited route is flagged, with no kit note", async () => {
    const edited = shippedRoute() + "// the site's own line\n";
    const { result, route } = await unreadableWith(edited);
    expect(route).toBe(edited);
    expect(result.notes).toContain(`${ROUTE_SERVER} differs from the shipped template`);
    expect(kitNote(result.notes)).toBeUndefined();
  });

  it("the kit 3 route still refuses outside dev and serves in dev", async () => {
    const { cwd } = await installOnKit("^3.0.0");
    const off = await loadDevMatch(cwd, { dev: false, uid: "home", sitePages: ONE_PAGE });
    expect(off.status).toBe(404);
    expect(off.body?.message).toBe("Not found");
    const on = await loadDevMatch(cwd, { dev: true, uid: "home", sitePages: ONE_PAGE });
    expect(on.ok, JSON.stringify(on)).toBe(true);
    expect(on.data?.uid).toBe("home");
  });

  it("re-running on a kit 3 site that is already current changes nothing", async () => {
    const { cwd } = await installOnKit("^3.0.0");
    const again = await matchHarness(
      { path: cwd },
      { ref: "https://ref.test" },
      { spawn: noopSpawn },
    );
    expect(again.notes ?? "").not.toContain(ROUTE_SERVER);
    expect(await read(cwd, ROUTE_SERVER)).toContain(KIT3_IMPORT);
  });

  it("upgrades a kit 3 site carrying the kit 2 render, instead of calling it hand-edited", async () => {
    // The P1-53 shape: installed before this fix, so its route imports the
    // name svelte-check cannot resolve on kit 3.
    const cwd = await siteOnKit("^3.0.0");
    await seed(cwd, ROUTE_SERVER, shippedRoute());
    const result = await matchHarness(
      { path: cwd },
      { ref: "https://ref.test" },
      { spawn: noopSpawn },
    );
    expect(result.status).toBe("applied");
    expect(await read(cwd, ROUTE_SERVER)).toBe(shippedRoute().replace(KIT2_IMPORT, KIT3_IMPORT));
    expect(result.notes).toContain(`${ROUTE_SERVER} upgraded from a previous version`);
    expect(result.notes ?? "").not.toContain(`${ROUTE_SERVER} differs`);
  });

  it("upgrades a kit 3 site carrying the kit 3 render of a PREVIOUS body (P1-53's hand fix)", async () => {
    // The 0.95.1 route with its import hand-changed to the kit 3 name: what a
    // kit 3 site does by hand to get `pnpm check` green, and what every kit 3
    // site holding this release's render will look like after the next one.
    const prev = MATCH_HARNESS_PREVIOUS[ROUTE_SERVER]![0]!;
    expect(occurrences(prev, KIT2_IMPORT)).toBe(1);
    const cwd = await siteOnKit("^3.0.0");
    await seed(cwd, ROUTE_SERVER, prev.replace(KIT2_IMPORT, KIT3_IMPORT));
    const result = await matchHarness(
      { path: cwd },
      { ref: "https://ref.test" },
      { spawn: noopSpawn },
    );
    expect(result.status).toBe("applied");
    expect(await read(cwd, ROUTE_SERVER)).toBe(shippedRoute().replace(KIT2_IMPORT, KIT3_IMPORT));
    expect(result.notes).toContain(`${ROUTE_SERVER} upgraded from a previous version`);
    expect(result.notes ?? "").not.toContain(`${ROUTE_SERVER} differs`);
  });

  // A site that ran the recipe on kit 3 and then declared kit 2 again, or no
  // kit at all (#1644). Its route imports `$app/env`, which kit 2 does not
  // have, and the recipe wrote it, so it is ours: replaced with the kit 2 body,
  // not flagged as hand-edited on every run.
  for (const spec of ["^2.61.1", null]) {
    it(`replaces the kit 3 render on a site back on ${spec ?? "no declared kit"}, instead of flagging it`, async () => {
      const cwd = await siteOnKit(spec);
      await seed(cwd, ROUTE_SERVER, shippedRoute().replace(KIT2_IMPORT, KIT3_IMPORT));
      const result = await matchHarness(
        { path: cwd },
        { ref: "https://ref.test" },
        { spawn: noopSpawn },
      );
      expect(result.status).toBe("applied");
      expect(await read(cwd, ROUTE_SERVER)).toBe(shippedRoute());
      expect(result.notes).toContain(`${ROUTE_SERVER} upgraded from a previous version`);
      expect(result.notes ?? "").not.toContain(`${ROUTE_SERVER} differs`);
    });
  }

  it("replaces the kit 3 render of a PREVIOUS body on a kit 2 site", async () => {
    const prev = MATCH_HARNESS_PREVIOUS[ROUTE_SERVER]![0]!;
    const cwd = await siteOnKit("^2.61.1");
    await seed(cwd, ROUTE_SERVER, prev.replace(KIT2_IMPORT, KIT3_IMPORT));
    const result = await matchHarness(
      { path: cwd },
      { ref: "https://ref.test" },
      { spawn: noopSpawn },
    );
    expect(await read(cwd, ROUTE_SERVER)).toBe(shippedRoute());
    expect(result.notes ?? "").not.toContain(`${ROUTE_SERVER} differs`);
  });

  it("still flags a hand-edited route on a kit 2 site, in either import", async () => {
    for (const body of [
      shippedRoute() + "// the site's own line\n",
      shippedRoute().replace(KIT2_IMPORT, KIT3_IMPORT) + "// the site's own line\n",
    ]) {
      const cwd = await siteOnKit("^2.61.1");
      await seed(cwd, ROUTE_SERVER, body);
      const result = await matchHarness(
        { path: cwd },
        { ref: "https://ref.test" },
        { spawn: noopSpawn },
      );
      expect(await read(cwd, ROUTE_SERVER)).toBe(body);
      expect(result.notes).toContain(`${ROUTE_SERVER} differs from the shipped template`);
    }
  });
});

describe("the installed harness's checkRef preflight", () => {
  // One install, re-seeded per case from the harness.json the recipe wrote, so
  // no case inherits another's config.
  let cwd = "";
  let seedCfg: Record<string, unknown> = {};

  beforeAll(async () => {
    cwd = await install();
    seedCfg = JSON.parse(await read(cwd, "matching/harness.json")) as Record<string, unknown>;
  });

  /** Re-seed harness.json and ask the preflight the gate asks. */
  async function checkRef(
    patch: Record<string, unknown>,
  ): Promise<{ code: number | string; out: string }> {
    await writeFile(
      join(cwd, "matching/harness.json"),
      JSON.stringify({ ...seedCfg, ...patch }, null, 2) + "\n",
      "utf-8",
    );
    return runIn(cwd, "node", ["matching/harness.mjs", "--check-ref"]);
  }

  it("GRANTS a reference that serves refMark, 200, no redirect and no candMark", async () => {
    const { code, out } = await withServer(
      (_req, res) => html(res, 200, "<html>build-9f2a1c</html>"),
      (origin) => checkRef({ ref: origin, refMark: "build-9f2a1c" }),
    );
    expect(out).toMatch(/^REF OK/m);
    expect(out).toMatch(/refMark present, candMark absent/);
    expect(code).toBe(0);
  });

  it("refuses a REF host listed in selfHosts", async () => {
    // No server: this arm fires before the fetch, and everything else is valid.
    const { code, out } = await checkRef({
      ref: "http://127.0.0.1:9",
      refMark: "build-9f2a1c",
      selfHosts: ["127.0.0.1:9"],
    });
    expect(out).toMatch(/REF REFUSED — REF host 127\.0\.0\.1:9 is in selfHosts/);
    expect(code).toBe(2);
  });

  it("refuses a REF whose host equals the candidate's", async () => {
    const { code, out } = await checkRef({
      ref: "http://127.0.0.1:9",
      cand: "http://127.0.0.1:9",
      refMark: "build-9f2a1c",
    });
    expect(out).toMatch(/REF REFUSED — REF host 127\.0\.0\.1:9 equals CAND's host/);
    expect(code).toBe(2);
  });

  it("refuses a reference that does not answer at all", async () => {
    const { code, out } = await checkRef({ ref: "http://127.0.0.1:1", refMark: "build-9f2a1c" });
    expect(out).toMatch(/REF REFUSED — GET http:\/\/127\.0\.0\.1:1\/ failed:/);
    expect(code).toBe(2);
  });

  it("refuses a non-200 EVEN WHEN the body carries refMark", async () => {
    const { code, out } = await withServer(
      (_req, res) => html(res, 503, "<html>build-9f2a1c</html>"),
      (origin) => checkRef({ ref: origin, refMark: "build-9f2a1c" }),
    );
    expect(out).toMatch(/REF REFUSED — GET .*→ HTTP 503, expected 200/);
    expect(code).toBe(2);
  });

  it("refuses a 404 carrying refMark — the arm is not pinned by 503 alone", async () => {
    // One value cannot tell `status !== 200` from `status >= 500`, and the
    // narrowing is the likelier drift: a reference page that has MOVED answers
    // 404, and a themed 404 served from the same build carries refMark, so the
    // preflight whose whole thesis is "a 200 is not evidence" would GRANT it.
    const { code, out } = await withServer(
      (_req, res) => html(res, 404, "<html>build-9f2a1c</html>"),
      (origin) => checkRef({ ref: origin, refMark: "build-9f2a1c" }),
    );
    expect(out).toMatch(/REF REFUSED — GET .*→ HTTP 404, expected 200/);
    expect(code).toBe(2);
  });

  it("refuses a 200 that carries a Location header — an answer that is really a redirect", async () => {
    // Deliberately 200-with-Location, not 302: `redirect: "manual"` leaves a real
    // 3xx as its own status, so the status arm above claims it first and this
    // arm is only ever reached by a 200 that redirects anyway.
    const { code, out } = await withServer(
      (_req, res) => html(res, 200, "<html>build-9f2a1c</html>", { location: "/elsewhere" }),
      (origin) => checkRef({ ref: origin, refMark: "build-9f2a1c" }),
    );
    expect(out).toMatch(/REF REFUSED — GET .*→ 200 redirect to \/elsewhere/);
    expect(code).toBe(2);
  });

  it("refuses a 200 whose body does NOT carry refMark — a 200 is not evidence", async () => {
    const { code, out } = await withServer(
      (_req, res) => html(res, 200, "<html>some other site</html>"),
      (origin) => checkRef({ ref: origin, refMark: "build-9f2a1c" }),
    );
    expect(out).toMatch(
      /served 200 but WITHOUT refMark "build-9f2a1c" — that is not the reference/,
    );
    expect(code).toBe(2);
  });

  it("refuses a reference that carries candMark — the host has cut over to OUR build", async () => {
    // refMark present too: without it this would refuse one arm earlier and the
    // case would pass while proving nothing about candMark.
    const { code, out } = await withServer(
      (_req, res) => html(res, 200, "<html>build-9f2a1c /_app/immutable/x.js</html>"),
      (origin) => checkRef({ ref: origin, refMark: "build-9f2a1c" }),
    );
    expect(out).toMatch(/contains candMark "_app\/immutable" — REF is serving OUR build/);
    expect(code).toBe(2);
  });
});

describe("the installed harness reports, not just refuses", () => {
  /** A page-diff report next.mjs will actually count: current schema, the
   *  harness's own threshold, no mask and not truncated. `meta` overrides
   *  fields of that default — a case that needs an UNcountable run states
   *  exactly which field makes it so. */
  async function writeReport(
    cwd: string,
    dir: string,
    regions: Array<{ viewport: number; label: string; mismatchFraction: number; pass: boolean }>,
    meta: Record<string, unknown> = {},
  ): Promise<void> {
    await mkdir(join(cwd, "matching", dir), { recursive: true });
    await writeFile(
      join(cwd, "matching", dir, "report.json"),
      JSON.stringify({
        meta: {
          schemaVersion: 1,
          threshold: 0.1,
          maxHeightDelta: 0.05,
          mask: [],
          neutralizeMedia: false,
          maskPhotos: false,
          truncated: false,
          ...meta,
        },
        overallPass: regions.every((r) => r.pass),
        regions: regions.map((r) => ({ ...r, heightDeltaFraction: 0 })),
      }),
      "utf-8",
    );
  }

  /** SPEC.md carrying a `## <page>` section for each named page, so gate.sh's
   *  Phase 1 preflight passes and the run under test is actually reached. */
  async function writeSpec(cwd: string, pages: string[]): Promise<void> {
    await writeFile(
      join(cwd, "matching/SPEC.md"),
      "# Reference spec\n\n" +
        pages.map((p) => `## ${p}\n\nOne section, so Phase 1 is done for this page.\n`).join("\n"),
      "utf-8",
    );
  }

  /** Drive gate.sh inside an installed site against a live reference, with a
   *  stub page-diff in `mode`. */
  async function gate(
    cwd: string,
    mode: string,
    args: string[] = ["smoke", "home"],
    env: NodeJS.ProcessEnv = {},
  ): Promise<{ code: number | string; out: string }> {
    const skill = await stubPageDiff();
    return withServer(
      (_req, res) => html(res, 200, "REFMARK-OK"),
      async (origin) => {
        await patchHarness(cwd, { ref: origin, refMark: "REFMARK-OK" });
        return runIn(cwd, "bash", ["matching/gate.sh", ...args], {
          MATCHING_SKILL_DIR: skill,
          STUB_PD_MODE: mode,
          ...env,
        });
      },
    );
  }

  /** Every region passing, at the harness's own threshold. */
  const allPass = (
    rs: Array<{ viewport: number; label: string; mismatchFraction: number; pass: boolean }>,
  ) => rs.map((r) => ({ ...r, mismatchFraction: 0.01, pass: true }));

  const CORPUS = [
    { viewport: 1440, label: "top", mismatchFraction: 0.5, pass: false },
    { viewport: 834, label: "top", mismatchFraction: 0.01, pass: true },
    { viewport: 390, label: "top", mismatchFraction: 0.02, pass: true },
  ];

  /** Give a page the anchors Phase 1 is supposed to produce. next.mjs REFUSES
   *  to score a page without them (#751), so every SCORING test has to supply
   *  them — and every test that asserts the refusal must NOT. */
  async function withAnchors(cwd: string, page: string, anchors: string[]): Promise<void> {
    const p = join(cwd, "matching/harness.json");
    const j = JSON.parse(await readFile(p, "utf-8")) as {
      pages: Record<string, Record<string, unknown>>;
    };
    j.pages[page] = { ...(j.pages[page] ?? {}), anchors };
    await writeFile(p, JSON.stringify(j, null, 2) + "\n", "utf-8");
  }

  /** page-diff's GRID FALLBACK: with no anchors it cuts each page into four
   *  even rows per viewport (lib/regions.mjs gridRows = 4), so a 3-viewport
   *  matrix yields 12 regions nobody specced.
   *
   *  12 is chosen so it can never coincide with the fake denominator
   *  (0 anchors + 1) x 3 = 3. That coincidence is the whole reason #751
   *  shipped green: the old fixture supplied exactly 3 regions, the fiction was
   *  also 3, and the two numbers agreed by accident. Any future fixture in this
   *  block must keep them distinct. */
  const GRID_12 = [1440, 834, 390].flatMap((viewport) =>
    [0, 1, 2, 3].map((r) => ({
      viewport,
      label: `grid-${r}-0`,
      mismatchFraction: 0.001,
      pass: true,
    })),
  );

  /** One anchor ("Section A") => page-diff cuts `top` + `Section A` at each of
   *  the 3 viewports = 6 regions. Matches the identity harness.mjs asserts. */
  const CORPUS_ANCHORED = [1440, 834, 390].flatMap((viewport) =>
    ["top", "Section A"].map((label) => ({
      viewport,
      label,
      mismatchFraction: viewport === 1440 && label === "top" ? 0.5 : 0.01,
      pass: !(viewport === 1440 && label === "top"),
    })),
  );

  it("next.mjs SCORES a real corpus and names the worst region", async () => {
    const cwd = await install();
    // Anchors supplied on purpose. This test used to run on the seed's
    // `anchors: []` and assert `SCORE 2/3`, with a comment deriving the 3 as
    // "(0 anchors + 1) × 3 viewports". That derivation is the #751 defect
    // stated as fact: without anchors page-diff does not cut by anchors at all.
    // It passed because the fixture happened to supply 3 regions too.
    await withAnchors(cwd, "home", ["Section A"]);
    await writeReport(cwd, "out-smoke-home", CORPUS_ANCHORED);

    const { code, out } = await runIn(cwd, "node", ["matching/next.mjs"]);
    // 6 = (1 anchor + 1) × 3 viewports — an identity that holds ONLY because
    // the page is anchored, which is why the denominator may be predicted here.
    expect(out).toMatch(/SCORE 5\/6 regions passing over 1 of 1 page\(s\)/);
    expect(out).toMatch(/1 open failure\(s\) \+ 0 declared floor\(s\)/);
    expect(out).toMatch(/NEXT: home — worst page/);
    expect(out).toMatch(/@1440\s+top\s+pixels 50\.0%/);
    expect(code).toBe(1); // work remains: rule 5's loop keeps going
    expect(out).not.toMatch(/no parseable gate run/);
    expect(out).not.toMatch(/NOT SCORABLE/);
  });

  it("next.mjs refuses a SHORT report — fewer regions than the anchors predict — with exit 2 (#756)", async () => {
    // Two anchors, matrix of 3: TOTALS is 9. A report carrying 8 is fully
    // countable (none of uncountable's arms counts regions), contributes no
    // failing region, and used to fall through to "Backlog is empty", exit 0.
    const cwd = await install();
    await withAnchors(cwd, "home", ["Section A", "Section B"]);
    const full = [1440, 834, 390].flatMap((viewport) =>
      ["top", "Section A", "Section B"].map((label) => ({
        viewport,
        label,
        mismatchFraction: 0.01,
        pass: true,
      })),
    );
    await writeReport(cwd, "out-smoke-home", full.slice(0, 8));

    const short = await runIn(cwd, "node", ["matching/next.mjs"]);
    expect(short.out).toMatch(
      /home: 8 region\(s\), expected 9 = \(2 anchors \+ 1\) x 3 viewport\(s\)/,
    );
    expect(short.out).not.toMatch(/Backlog is empty/);
    expect(short.code).toBe(2);
  });

  it("next.mjs still GRANTS the same corpus once the report is full (#756 control)", async () => {
    const cwd = await install();
    await withAnchors(cwd, "home", ["Section A", "Section B"]);
    const full = [1440, 834, 390].flatMap((viewport) =>
      ["top", "Section A", "Section B"].map((label) => ({
        viewport,
        label,
        mismatchFraction: 0.01,
        pass: true,
      })),
    );
    await writeReport(cwd, "out-smoke-home", full);

    const ok = await runIn(cwd, "node", ["matching/next.mjs"]);
    expect(ok.out).toMatch(/SCORE 9\/9 regions passing/);
    expect(ok.out).toMatch(/Backlog is empty/);
    expect(ok.out).not.toMatch(/expected 9/);
    expect(ok.code).toBe(0);
  });

  /** Four completed runs of the same anchored corpus, one failing region flat
   *  across all of them — exactly what the stall detector must report, unless
   *  the operator has ruled on it. FOUR, not three: the first run sets the
   *  baseline and a strike is a run that failed to improve on it, so three
   *  identical runs are two strikes and read "clear" — the control below
   *  measured that with a three-run corpus. strikes.mjs reads `meta.ref` to
   *  attribute a run to its page and `meta.generatedAt` to order them. */
  async function flatCorpus(cwd: string): Promise<void> {
    await withAnchors(cwd, "home", ["Section A"]);
    for (const [i, at] of ["2026-09-01", "2026-09-02", "2026-09-03", "2026-09-04"].entries()) {
      await writeReport(cwd, `out-r${i + 1}-home`, CORPUS_ANCHORED, {
        ref: "https://ref.test/",
        generatedAt: `${at}T00:00:00.000Z`,
      });
    }
  }

  it("strikes.mjs reports the flat region as STALLED when nobody has ruled on it (#772 control)", async () => {
    const cwd = await install();
    await flatCorpus(cwd);
    const { code, out } = await runIn(cwd, "node", ["matching/strikes.mjs"]);
    expect(out).toMatch(/STALLED — 1 failing region\(s\)/);
    expect(out).toMatch(/home @1440 {2}"top"/);
    expect(code).toBe(1);
  });

  it("strikes.mjs skips an operator-ACCEPTED region and says how many it skipped (#772)", async () => {
    const cwd = await install();
    await flatCorpus(cwd);
    await writeFile(
      join(cwd, "matching/floors.mjs"),
      `export const FLOORS = [];
export const ACCEPTED = [
  { match: (r, page) => page === "home" && r.viewport === 1440 && r.label === "top", why: "left failing on purpose" },
];
`,
      "utf-8",
    );
    const { code, out } = await runIn(cwd, "node", ["matching/strikes.mjs"]);
    expect(out).toMatch(/1 region\(s\) skipped as operator-accepted/);
    expect(out).toMatch(/strikes: clear/);
    expect(out).not.toMatch(/STALLED/);
    expect(code).toBe(0);
  });

  it("next.mjs exits 0 with no agenda once every region passes", async () => {
    const cwd = await install();
    // Anchored, for the same reason as above: the previous version of this test
    // asserted `SCORE 3/3` + "Backlog is empty" over a page with NO anchors,
    // which is precisely the false green #751 reports. A clean run may only be
    // claimed for a page Phase 1 actually finished.
    await withAnchors(cwd, "home", ["Section A"]);
    await writeReport(
      cwd,
      "out-smoke-home",
      CORPUS_ANCHORED.map((r) => ({ ...r, mismatchFraction: 0.01, pass: true })),
    );

    const { code, out } = await runIn(cwd, "node", ["matching/next.mjs"]);
    expect(out).toMatch(/SCORE 6\/6 regions passing over 1 of 1 page\(s\)/);
    expect(out).toMatch(/No open geometry failures/);
    expect(out).toMatch(/Backlog is empty/);
    expect(code).toBe(0);
  });

  // --- next.mjs: a page that never ran is not subtracted from BOTH sides
  //
  // The denominator was summed over the pages that HAPPENED to report, so a
  // page whose page-diff crashed contributed to neither the numerator nor the
  // denominator: 8 of 9 pages could read SCORE 160/160 while the ninth was
  // never measured, and `rows` being empty then printed "Backlog is empty".

  it("next.mjs keeps a page it never measured in the denominator", async () => {
    const cwd = await install();
    await patchHarnessPages(cwd, ["other"]);
    // Both pages ANCHORED. #751 refuses to score a page without anchors, so a
    // denominator case has to be built on pages that can carry a score at all;
    // the refusal itself is proven separately, below.
    await withAnchors(cwd, "home", ["Section A"]);
    await withAnchors(cwd, "other", ["Section A"]);
    await writeReport(cwd, "out-smoke-home", allPass(CORPUS_ANCHORED));

    // Deliberately no exit-code assertion: the DENOMINATOR and the REFUSAL are
    // separate arms and have to be separately provable. Deleting the refusal
    // must redden the case below and leave this one green.
    const { out } = await runIn(cwd, "node", ["matching/next.mjs"]);
    // 12 = two declared pages x (1 anchor + 1) x 3 viewports. Summed over the
    // pages that reported it would read 6/6 — a full score over half the site.
    expect(out).toMatch(
      /SCORE 6\/12 regions passing over 2 of 2 page\(s\) — 1 page\(s\) NOT MEASURED/,
    );
    expect(out).toMatch(/other\s+\?\/6\s+NOT MEASURED/);
    // ?/6, never 0/6: an unmeasured page is not a page that scored zero.
    expect(out).not.toMatch(/other\s+0\/6/);
  });

  it("next.mjs refuses the backlog-empty green while a declared page has no run", async () => {
    const cwd = await install();
    await patchHarnessPages(cwd, ["other"]);
    await withAnchors(cwd, "home", ["Section A"]);
    await withAnchors(cwd, "other", ["Section A"]);
    // Every region of the ONE page that reported passes, so `rows` is empty and
    // the old code printed "Backlog is empty" and exited 0 over a page nobody
    // had looked at.
    await writeReport(cwd, "out-smoke-home", allPass(CORPUS_ANCHORED));

    const { code, out } = await runIn(cwd, "node", ["matching/next.mjs"]);
    expect(out).toMatch(/have no countable gate run — other/);
    expect(out).toMatch(/Re-run: bash matching\/gate\.sh <tag> other/);
    expect(code).toBe(2);
    expect(out).not.toMatch(/No open geometry failures|Backlog is empty/);
  });

  it("next.mjs still reports and exits 0 when every declared page is measured and passing", async () => {
    // THE GRANT. A refusal proven only to refuse is not proven.
    const cwd = await install();
    await patchHarnessPages(cwd, ["other"]);
    await withAnchors(cwd, "home", ["Section A"]);
    await withAnchors(cwd, "other", ["Section A"]);
    await writeReport(cwd, "out-smoke-home", allPass(CORPUS_ANCHORED));
    await writeReport(cwd, "out-smoke-other", allPass(CORPUS_ANCHORED));

    const { code, out } = await runIn(cwd, "node", ["matching/next.mjs"]);
    expect(out).toMatch(/SCORE 12\/12 regions passing/);
    expect(out).toMatch(/No open geometry failures/);
    expect(code).toBe(0);
    expect(out).not.toMatch(/NOT MEASURED/);
  });

  it("next.mjs names a page whose only report ran at a different threshold, instead of dropping it from both sides", async () => {
    // Two pages, not one: with a single page and no countable report at all,
    // the empty-corpus guard above claims the run first and this arm is never
    // reached. This is the case that proves next.mjs asks the SHARED predicate
    // in harness.mjs rather than a leftover inline copy.
    const cwd = await install();
    await patchHarnessPages(cwd, ["other"]);
    await patchHarness(cwd, { threshold: 0.2 });
    // After patchHarness, which rewrites the file this reads back.
    await withAnchors(cwd, "home", ["Section A"]);
    await withAnchors(cwd, "other", ["Section A"]);
    await writeReport(cwd, "out-smoke-home", allPass(CORPUS_ANCHORED), { threshold: 0.2 });
    await writeReport(cwd, "out-smoke-other", allPass(CORPUS_ANCHORED), { threshold: 0.1 });

    const { code, out } = await runIn(cwd, "node", ["matching/next.mjs"]);
    expect(out).toMatch(/other\s+\?\/6\s+NOT MEASURED/);
    expect(out).toMatch(/have no countable gate run — other/);
    expect(code).toBe(2);
    expect(out).not.toMatch(/SCORE 12\/12/);
  });

  it("the PAUSED switch silences the agenda a scoring corpus would otherwise produce", async () => {
    const cwd = await install();
    await withAnchors(cwd, "home", ["Section A"]);
    await writeReport(cwd, "out-smoke-home", CORPUS_ANCHORED);
    // Same corpus as the scoring case above, which exits 1 with a named region.
    await writeFile(join(cwd, "matching/PAUSED"), "waiting on the operator\n", "utf-8");

    const { code, out } = await runIn(cwd, "node", ["matching/next.mjs"]);
    expect(out).toMatch(/MATCHING PAUSED — no agenda, and none is to be inferred/);
    expect(out).toContain("waiting on the operator");
    expect(out).not.toMatch(/SCORE/);
    expect(out).not.toMatch(/NEXT:/);
    expect(code).toBe(0);
  });

  it("gate.sh RUNS the page once the reference verifies and SPEC.md has its section", async () => {
    // THE LOAD-BEARING GRANT — a guard proven only to refuse is not proven.
    //
    // This case used to drive stubSkill(), a page-diff that answers --version
    // and NOTHING else: it writes no report, exits 0, and the gate printed ALL
    // DONE over it. That is exactly the false green now under test, so the stub
    // is a real one and the green has to state what it is made of.
    const cwd = await install();
    await writeSpec(cwd, ["home"]);

    const { code, out } = await gate(cwd, "ok");

    expect(out).toMatch(/REF OK/);
    expect(out).toMatch(/########## home ##########/);
    expect(out).toMatch(/home exit=0/);
    expect(out).toMatch(/ALL DONE \(smoke\) — 1 of 1 page\(s\) measured/);
    expect(code).toBe(0);
    expect(out).not.toMatch(/REFUSED/);
    expect(out).not.toMatch(/NOT MEASURED|GATE INCOMPLETE/);
  });

  // --- gate.sh: ALL DONE has to be produced by runs that HAPPENED
  //
  // It was not. `echo "$page exit=$?"` printed the status and discarded it, and
  // ALL DONE was unconditional: measured on a real site with the reference
  // alive and no dev server, every page-diff died before writing anything and
  // the gate printed `home exit=1` / `ALL DONE (smoke)` and exited 0.

  it("gate.sh refuses when a page-diff wrote no report — the ALL DONE this guard exists for", async () => {
    const cwd = await install();
    await writeSpec(cwd, ["home"]);

    const { code, out } = await gate(cwd, "crash");
    expect(out).toMatch(/home exit=1/);
    expect(out).toMatch(/GATE INCOMPLETE \(smoke\) — 1 of 1 page\(s\) produced no/);
    expect(out).toMatch(/NOT MEASURED/);
    expect(out).toMatch(/no report\.json/);
    expect(code).toBe(2);
    expect(out).not.toMatch(/ALL DONE/);
  });

  it("gate.sh still finishes for a page that RAN and failed — the gate measures, next.mjs scores", async () => {
    // THE CASE THAT STOPS THE WRONG FIX. page-diff exits 1 for a region that
    // legitimately FAILED and 1 for a crash before it looked, so propagating
    // $? as a pass/fail signal would break every normal round — a matching
    // round's steady state is a failing gate.
    const cwd = await install();
    await writeSpec(cwd, ["home"]);

    const { code, out } = await gate(cwd, "fail");
    expect(out).toMatch(/home exit=1/);
    expect(out).toMatch(/ALL DONE \(smoke\) — 1 of 1 page\(s\) measured/);
    expect(code).toBe(0);
    expect(out).not.toMatch(/NOT MEASURED|GATE INCOMPLETE/);
  });

  it("gate.sh refuses a report left over from a previous round under the same tag", async () => {
    // THE SAME-SHAPE-ONE-STEP-ALONG CASE. lib/report.mjs mkdir -p's the output
    // directory and never clears it, so a crashed re-run under a tag used
    // before leaves the previous round's report byte-identical — and "require
    // report.json" alone would green on it.
    const cwd = await install();
    await writeSpec(cwd, ["home"]);
    await writeReport(cwd, "out-smoke-home", allPass(CORPUS), {
      generatedAt: "2020-01-01T00:00:00.000Z",
      viewports: [1440, 834, 390],
      sections: [],
    });

    const { code, out } = await gate(cwd, "crash");
    expect(out).toMatch(/STALE — written 2020-01-01/);
    expect(out).toMatch(/GATE INCOMPLETE/);
    expect(code).toBe(2);
    expect(out).not.toMatch(/ALL DONE/);

    // The freshness evidence is meta.generatedAt, not the file's mtime: this
    // arm's report is written by the run itself, seconds old on disk, and dated
    // 2020. An mtime check would grant it.
    const cwd2 = await install();
    await writeSpec(cwd2, ["home"]);
    const past = await gate(cwd2, "past", ["fresh", "home"]);
    expect(past.out).toMatch(/STALE — written 2020-01-01/);
    expect(past.code).toBe(2);
    expect(past.out).not.toMatch(/ALL DONE/);

    // startedAt is REQUIRED. An optional third argument would be a fail-open
    // door in exactly the guard this case is about.
    const usage = await runIn(cwd, "node", [
      "matching/harness.mjs",
      "--check-run",
      "home",
      "matching/out-smoke-home",
    ]);
    expect(usage.out).toMatch(/usage: harness\.mjs --check-run <page> <out-dir> <startedAt-iso>/);
    expect(usage.code).toBe(2);
  });

  // --- uncountable(): every arm, through BOTH callers
  //
  // The predicate is shared between harness.mjs's --check-run (which gate.sh
  // asks per run) and next.mjs (which scores). The changeset claims the two
  // "cannot drift about what counts" — that claim is only true for the arms
  // something exercises. Four of the six had no case at all: DELETING
  // `if (m.truncated) return "truncated";` left the whole suite green, and a
  // real page-diff report carrying meta.truncated then scored as if the tail
  // had been measured. Deletion is also the weakest mutation available; each
  // arm below is proven by NARROWING its own condition, not by removing it.
  const UNCOUNTABLE_ARMS: Array<{ what: string; meta: Record<string, unknown>; why: RegExp }> = [
    {
      what: "a run at a schema this scorer does not speak",
      meta: { schemaVersion: 99 },
      why: /schema/,
    },
    { what: "a --mask diagnostic", meta: { mask: ["hero"] }, why: /mask=\[hero\]/ },
    { what: "a media-neutralised run", meta: { neutralizeMedia: true }, why: /neutralize-media/ },
    { what: "a --mask-photos probe", meta: { maskPhotos: true }, why: /mask-photos/ },
    { what: "a truncated run", meta: { truncated: true }, why: /truncated/ },
    {
      what: "a --pin-state diagnostic",
      meta: { pinState: "document.querySelector('.hero').remove()" },
      why: /pin-state/,
    },
    {
      what: "a run at someone else's threshold",
      meta: { threshold: 0.25 },
      why: /threshold 0\.25 != 0\.1/,
    },
  ];

  for (const arm of UNCOUNTABLE_ARMS) {
    it(`--check-run refuses ${arm.what}, and names why`, async () => {
      const cwd = await install();
      const started = new Date(Date.now() - 60_000).toISOString();
      await writeReport(cwd, "out-arm-home", allPass(CORPUS), {
        generatedAt: new Date().toISOString(),
        viewports: [1440, 834, 390],
        sections: [],
        ...arm.meta,
      });
      const { code, out } = await runIn(cwd, "node", [
        "matching/harness.mjs",
        "--check-run",
        "home",
        "matching/out-arm-home",
        started,
      ]);
      // the GRANT half is the sibling case below: this report is otherwise
      // perfectly countable, so only the one field under test can refuse it
      expect(out).toMatch(/next\.mjs would not count this run/);
      expect(out).toMatch(arm.why);
      expect(code).toBe(2);
    });

    it(`next.mjs will not score ${arm.what} either — one predicate, two callers`, async () => {
      const cwd = await install();
      await writeReport(cwd, "out-arm-home", allPass(CORPUS), {
        generatedAt: new Date().toISOString(),
        viewports: [1440, 834, 390],
        sections: [],
        ...arm.meta,
      });
      const { code, out } = await runIn(cwd, "node", ["matching/next.mjs"]);
      // whatever the arm, the run must not reach the score, and the page is
      // named with the reason uncountable() gave: no arm falls back to "no
      // parseable gate run" while a report sits under matching/.
      expect(out).toMatch(arm.why);
      expect(out).toMatch(/gate\.sh <tag> home/);
      expect(out).not.toMatch(/no parseable gate run/);
      expect(out).not.toMatch(/SCORE /);
      expect(code).toBe(2);
    });
  }

  it("--check-run GRANTS the same report once nothing makes it uncountable", async () => {
    // Without this the six refusals above are satisfied by a guard that refuses
    // everything. Same fixture, no meta override.
    const cwd = await install();
    const started = new Date(Date.now() - 60_000).toISOString();
    await writeReport(cwd, "out-arm-home", allPass(CORPUS), {
      generatedAt: new Date().toISOString(),
      viewports: [1440, 834, 390],
      sections: [],
    });
    const { code, out } = await runIn(cwd, "node", [
      "matching/harness.mjs",
      "--check-run",
      "home",
      "matching/out-arm-home",
      started,
    ]);
    expect(out).toMatch(/region\(s\) over 3 viewport\(s\), written /);
    expect(out).not.toMatch(/would not count/);
    expect(code).toBe(0);
  });

  // --- the scroll page time (harness.json scrollPageTime / scrollSteps)
  //
  // A Blux reference loads its photos and reveals from timers, so a capture
  // that scrolls with the page clock paused compares every band below the hero
  // with a blank (reddoorla/claude-skills#30; reddoorla/the-tower-burbank#20).
  // harness.json says how the reference must be loaded; a report taken any
  // other way must not count, through either caller.
  const SCROLL_ARMS: Array<{
    what: string;
    harness: Record<string, unknown>;
    meta: Record<string, unknown>;
    why: RegExp;
  }> = [
    {
      what: "a run with no scroll page time where harness.json sets 250",
      harness: { scrollPageTime: 250 },
      meta: {},
      why: /scroll-page-time 0ms != 250ms/,
    },
    {
      what: "a run at another scroll page time",
      harness: { scrollPageTime: 250 },
      meta: { scrollPageTimeMs: 100, scrollSteps: 80 },
      why: /scroll-page-time 100ms != 250ms/,
    },
    {
      what: "a run at another step count",
      harness: { scrollPageTime: 250 },
      meta: { scrollPageTimeMs: 250, scrollSteps: 40 },
      why: /scroll-steps 40 != 80/,
    },
    {
      what: "a run at the configured time but another configured step count",
      harness: { scrollPageTime: 250, scrollSteps: 40 },
      meta: { scrollPageTimeMs: 250, scrollSteps: 80 },
      why: /scroll-steps 80 != 40/,
    },
    {
      what: "a scrolled run where harness.json sets no scroll page time",
      harness: {},
      meta: { scrollPageTimeMs: 250, scrollSteps: 80 },
      why: /scroll-page-time 250ms != 0ms/,
    },
  ];

  for (const arm of SCROLL_ARMS) {
    it(`--check-run refuses ${arm.what}, and names why`, async () => {
      const cwd = await install();
      await patchHarness(cwd, arm.harness);
      const started = new Date(Date.now() - 60_000).toISOString();
      await writeReport(cwd, "out-arm-home", allPass(CORPUS), {
        generatedAt: new Date().toISOString(),
        viewports: [1440, 834, 390],
        sections: [],
        ...arm.meta,
      });
      const { code, out } = await runIn(cwd, "node", [
        "matching/harness.mjs",
        "--check-run",
        "home",
        "matching/out-arm-home",
        started,
      ]);
      expect(out).toMatch(/next\.mjs would not count this run/);
      expect(out).toMatch(arm.why);
      expect(code).toBe(2);
    });

    it(`next.mjs will not score ${arm.what} either`, async () => {
      const cwd = await install();
      await patchHarness(cwd, arm.harness);
      await writeReport(cwd, "out-arm-home", allPass(CORPUS), {
        generatedAt: new Date().toISOString(),
        viewports: [1440, 834, 390],
        sections: [],
        ...arm.meta,
      });
      const { code, out } = await runIn(cwd, "node", ["matching/next.mjs"]);
      // #2380: a run refused for its scroll page time is named, not reported
      // as an empty corpus
      expect(out).toMatch(arm.why);
      expect(out).toMatch(/gate\.sh <tag> home/);
      expect(out).not.toMatch(/no parseable gate run/);
      expect(out).not.toMatch(/SCORE /);
      expect(code).toBe(2);
    });
  }

  it("next.mjs names a blanked page for a scroll refusal, next to a schema refusal, in one block (#2380 review)", async () => {
    const cwd = await install();
    await patchHarnessPages(cwd, ["about"]);
    await patchHarness(cwd, { scrollPageTime: 250 });
    await withAnchors(cwd, "home", ["Section A"]);
    await withAnchors(cwd, "about", ["Section A"]);
    await writeReport(cwd, "out-old-home", allPass(CORPUS_ANCHORED), { schemaVersion: 99 });
    await writeReport(cwd, "out-slow-about", allPass(CORPUS_ANCHORED), {
      scrollPageTimeMs: 0,
      scrollSteps: 80,
    });
    const { code, out } = await runIn(cwd, "node", ["matching/next.mjs"]);
    expect(out).toMatch(/home: report schema is not/);
    expect(out).toMatch(/about: scroll-page-time 0ms != 250ms/);
    expect(out.match(/^\s+about: /gm)?.length).toBe(1);
    expect(out).not.toMatch(/came from a different page-diff/);
    expect(code).toBe(2);
  });

  it("next.mjs names a page whose old run was a schema mismatch and whose newest run was refused for scroll time (#2380 review)", async () => {
    const cwd = await install();
    await patchHarness(cwd, { scrollPageTime: 250 });
    await writeReport(cwd, "out-old-home", allPass(CORPUS_ANCHORED), { schemaVersion: 99 });
    await writeReport(cwd, "out-slow-home", allPass(CORPUS_ANCHORED), {
      scrollPageTimeMs: 0,
      scrollSteps: 80,
    });
    const { code, out } = await runIn(cwd, "node", ["matching/next.mjs"]);
    expect(out).toMatch(/home: report schema is not .*scroll-page-time 0ms != 250ms/);
    expect(out).not.toMatch(/came from a different page-diff/);
    expect(code).toBe(2);
  });

  it("next.mjs still stops the score for a schema refusal beside a page that counts (#2380 review)", async () => {
    const cwd = await install();
    await patchHarnessPages(cwd, ["about"]);
    await withAnchors(cwd, "home", ["Section A"]);
    await withAnchors(cwd, "about", ["Section A"]);
    await writeReport(cwd, "out-old-home", allPass(CORPUS_ANCHORED), { schemaVersion: 99 });
    await writeReport(cwd, "out-good-about", allPass(CORPUS_ANCHORED));
    const { code, out } = await runIn(cwd, "node", ["matching/next.mjs"]);
    expect(out).toMatch(/home: report schema is not/);
    expect(out).not.toMatch(/SCORE /);
    expect(code).toBe(2);
  });

  it("next.mjs still scores a page while naming a blanked page beside it (#2380 review)", async () => {
    const cwd = await install();
    await patchHarnessPages(cwd, ["about"]);
    await patchHarness(cwd, { scrollPageTime: 250 });
    await withAnchors(cwd, "home", ["Section A"]);
    await withAnchors(cwd, "about", ["Section A"]);
    await writeReport(cwd, "out-good-home", allPass(CORPUS_ANCHORED), {
      scrollPageTimeMs: 250,
      scrollSteps: 80,
    });
    await writeReport(cwd, "out-slow-about", allPass(CORPUS_ANCHORED), {
      scrollPageTimeMs: 0,
      scrollSteps: 80,
    });
    const { out } = await runIn(cwd, "node", ["matching/next.mjs"]);
    expect(out).toMatch(/about: scroll-page-time 0ms != 250ms/);
    expect(out).toMatch(/SCORE /);
  });

  it("next.mjs names the refused scroll page time of a page that still has a counted run (#2380)", async () => {
    const cwd = await install();
    await patchHarness(cwd, { scrollPageTime: 250 });
    await writeReport(cwd, "out-smoke-home", allPass(CORPUS), {
      generatedAt: new Date().toISOString(),
      viewports: [1440, 834, 390],
      sections: [],
      scrollPageTimeMs: 250,
      scrollSteps: 80,
    });
    await writeReport(cwd, "out-arm-home", allPass(CORPUS), {
      generatedAt: new Date().toISOString(),
      viewports: [1440, 834, 390],
      sections: [],
    });
    const { out } = await runIn(cwd, "node", ["matching/next.mjs"]);
    expect(out).toMatch(/home: 1 run\(s\) not counted — scroll-page-time 0ms != 250ms \(1 run\)/);
    expect(out).toMatch(/SCORE /);
    expect(out).not.toMatch(/no parseable gate run/);
  });

  it("next.mjs keeps a masked probe out of the named reasons while the page still counts (#2380)", async () => {
    const cwd = await install();
    await writeReport(cwd, "out-smoke-home", allPass(CORPUS), {
      generatedAt: new Date().toISOString(),
      viewports: [1440, 834, 390],
      sections: [],
    });
    await writeReport(cwd, "out-probe-home", allPass(CORPUS), {
      generatedAt: new Date().toISOString(),
      viewports: [1440, 834, 390],
      sections: [],
      mask: ["hero"],
    });
    const { out } = await runIn(cwd, "node", ["matching/next.mjs"]);
    expect(out).toMatch(/SCORE /);
    expect(out).not.toMatch(/mask=/);
  });

  it("--check-run GRANTS a report taken at the configured scroll page time and steps", async () => {
    // Without this the refusals above are satisfied by a guard that refuses
    // every scrolled run.
    const cwd = await install();
    await patchHarness(cwd, { scrollPageTime: 250 });
    const started = new Date(Date.now() - 60_000).toISOString();
    await writeReport(cwd, "out-arm-home", allPass(CORPUS), {
      generatedAt: new Date().toISOString(),
      viewports: [1440, 834, 390],
      sections: [],
      scrollPageTimeMs: 250,
      scrollSteps: 80,
    });
    const { code, out } = await runIn(cwd, "node", [
      "matching/harness.mjs",
      "--check-run",
      "home",
      "matching/out-arm-home",
      started,
    ]);
    expect(out).toMatch(/RUN OK/);
    expect(code).toBe(0);
  });

  const BAD_SCROLL_CONFIG: Array<{ what: string; harness: Record<string, unknown>; why: RegExp }> =
    [
      {
        what: "a scrollPageTime given as a string",
        harness: { scrollPageTime: "250" },
        why: /scrollPageTime "250" must be a number of ms/,
      },
      {
        what: "a negative scrollPageTime",
        harness: { scrollPageTime: -1 },
        why: /scrollPageTime -1 must be a number of ms/,
      },
      {
        what: "a scrollSteps of 0",
        harness: { scrollPageTime: 250, scrollSteps: 0 },
        why: /scrollSteps 0 must be a positive integer/,
      },
      {
        what: "a fractional scrollSteps",
        harness: { scrollPageTime: 250, scrollSteps: 2.5 },
        why: /scrollSteps 2\.5 must be a positive integer/,
      },
      {
        what: "scrollSteps with no scroll page time",
        harness: { scrollSteps: 40 },
        why: /scrollSteps is set but scrollPageTime is 0/,
      },
    ];

  for (const bad of BAD_SCROLL_CONFIG) {
    it(`gate.sh refuses to start on ${bad.what}, before any run`, async () => {
      const cwd = await install();
      await writeSpec(cwd, ["home"]);
      // gate() patches ref and refMark over this, keeping the bad key
      await patchHarness(cwd, bad.harness);
      const { code, out } = await gate(cwd, "ok");
      expect(out).toMatch(bad.why);
      expect(out).not.toMatch(/########## home/);
      expect(code).toBe(2);
    });
  }

  it("gate.sh passes the scroll page time to page-diff, prints its header, and counts the run", async () => {
    const cwd = await install();
    await writeSpec(cwd, ["home"]);
    await patchHarness(cwd, { scrollPageTime: 250 });
    const { code, out } = await gate(cwd, "ok");
    expect(out).toMatch(
      /page-diff — PASS {2}\(threshold=0\.1, scroll-page-time=250ms x 80 steps\)/,
    );
    expect(out).toMatch(/ALL DONE \(smoke\) — 1 of 1 page\(s\) measured/);
    expect(code).toBe(0);
    const report = JSON.parse(
      await readFile(join(cwd, "matching/out-smoke-home/report.json"), "utf-8"),
    ) as { meta: { scrollPageTimeMs: number; scrollSteps: number } };
    expect(report.meta.scrollPageTimeMs).toBe(250);
    expect(report.meta.scrollSteps).toBe(80);
  });

  it("gate.sh passes no scroll flag when harness.json sets none — a site's runs are as before", async () => {
    const cwd = await install();
    await writeSpec(cwd, ["home"]);
    const { code, out } = await gate(cwd, "ok");
    expect(out).toMatch(/page-diff — PASS {2}\(threshold=0\.1\)/);
    expect(out).toMatch(/ALL DONE/);
    expect(code).toBe(0);
    const report = JSON.parse(
      await readFile(join(cwd, "matching/out-smoke-home/report.json"), "utf-8"),
    ) as { meta: { scrollPageTimeMs: number } };
    expect(report.meta.scrollPageTimeMs).toBe(0);
  });

  it("gate.sh refuses a page-diff that does not take --scroll-page-time, before any run", async () => {
    // Its argument parser drops an unknown flag silently, so the run would
    // capture the reference blank and only --check-run would notice.
    const cwd = await install();
    await writeSpec(cwd, ["home"]);
    await patchHarness(cwd, { scrollPageTime: 250 });
    const { code, out } = await gate(cwd, "ok", ["smoke", "home"], { STUB_PD_OLD: "1" });
    expect(out).toMatch(/does not take --scroll-page-time/);
    expect(out).not.toMatch(/########## home/);
    expect(code).toBe(2);
  });

  it("strikes.mjs leaves runs at another scroll page time out of a region's history", async () => {
    // Three blank-reference runs at 0, then one real run at 250, all flat. The
    // old runs must not make three strikes against the first real one.
    const cwd = await install();
    await patchHarness(cwd, { scrollPageTime: 250 });
    await flatCorpus(cwd); // four runs, no scrollPageTimeMs: taken at 0
    const control = await runIn(cwd, "node", ["matching/strikes.mjs"]);
    expect(control.out).toMatch(/clear/);
    expect(control.code).toBe(0);
    // the same four, now taken at 250: they are comparable, so the stall shows
    for (const i of [1, 2, 3, 4]) {
      const p = join(cwd, "matching", `out-r${i}-home`, "report.json");
      const j = JSON.parse(await readFile(p, "utf-8")) as { meta: Record<string, unknown> };
      j.meta.scrollPageTimeMs = 250;
      j.meta.scrollSteps = 80;
      await writeFile(p, JSON.stringify(j), "utf-8");
    }
    const stalled = await runIn(cwd, "node", ["matching/strikes.mjs"]);
    expect(stalled.out).toMatch(/STALLED — 1 failing region\(s\)/);
    expect(stalled.code).toBe(1);
  });

  it("strikes.mjs leaves an OLD-SCHEMA run at another scroll page time out of the history", async () => {
    // uncountable() answers "schema" before any other arm. Strikes waives the
    // schema, so it must still ask the rest: three schema-0 blank-reference
    // runs must not stall the first real run.
    const cwd = await install();
    await patchHarness(cwd, { scrollPageTime: 250 });
    await flatCorpus(cwd);
    for (const i of [1, 2, 3]) {
      const p = join(cwd, "matching", `out-r${i}-home`, "report.json");
      const j = JSON.parse(await readFile(p, "utf-8")) as { meta: Record<string, unknown> };
      delete j.meta.schemaVersion;
      await writeFile(p, JSON.stringify(j), "utf-8");
    }
    const p4 = join(cwd, "matching", "out-r4-home", "report.json");
    const j4 = JSON.parse(await readFile(p4, "utf-8")) as { meta: Record<string, unknown> };
    j4.meta.scrollPageTimeMs = 250;
    j4.meta.scrollSteps = 80;
    await writeFile(p4, JSON.stringify(j4), "utf-8");
    const { code, out } = await runIn(cwd, "node", ["matching/strikes.mjs"]);
    expect(out).toMatch(/clear/);
    expect(code).toBe(0);
  });

  for (const probe of [
    { what: "another step count", meta: { scrollPageTimeMs: 250, scrollSteps: 20 } },
    { what: "a pin", meta: { scrollPageTimeMs: 250, scrollSteps: 80, pinState: "1" } },
    {
      what: "a mask, written at an old schema",
      meta: { scrollPageTimeMs: 250, scrollSteps: 80, mask: ["top"], schemaVersion: 0 },
    },
  ])
    it(`strikes.mjs: a later probe at ${probe.what} does not clear a stall next.mjs still scores`, async () => {
      // Four comparable flat runs stall; a fifth run the scorer refuses, with
      // the region apparently fixed, must not read as the improvement.
      const cwd = await install();
      await patchHarness(cwd, { scrollPageTime: 250 });
      await flatCorpus(cwd);
      for (const i of [1, 2, 3, 4]) {
        const p = join(cwd, "matching", `out-r${i}-home`, "report.json");
        const j = JSON.parse(await readFile(p, "utf-8")) as { meta: Record<string, unknown> };
        j.meta.scrollPageTimeMs = 250;
        j.meta.scrollSteps = 80;
        await writeFile(p, JSON.stringify(j), "utf-8");
      }
      await writeReport(cwd, "out-r5-home", allPass(CORPUS_ANCHORED), {
        ref: "https://ref.test/",
        generatedAt: "2026-09-05T00:00:00.000Z",
        ...probe.meta,
      });
      const { code, out } = await runIn(cwd, "node", ["matching/strikes.mjs"]);
      expect(out).toMatch(/STALLED — 1 failing region\(s\)/);
      expect(code).toBe(1);
    });

  it("--check-run refuses a report one second older than the run, not just a 2020 one", async () => {
    // The freshness arm is `at < since`, with no slack. The only stale fixture
    // in this file is dated 2020, so widening the comparison to
    // `at < since - 86400000` — a day of slack — survives it: a six-year-old
    // report is refused either way. A report written ONE SECOND before the run
    // started is the case the guard's own comment describes (a crashed re-run
    // under a tag used before), and it is the one that pins the boundary.
    const cwd = await install();
    const started = new Date();
    await writeReport(cwd, "out-fresh-home", allPass(CORPUS), {
      generatedAt: new Date(started.getTime() - 1000).toISOString(),
      viewports: [1440, 834, 390],
      sections: [],
    });
    const { code, out } = await runIn(cwd, "node", [
      "matching/harness.mjs",
      "--check-run",
      "home",
      "matching/out-fresh-home",
      started.toISOString(),
    ]);
    expect(out).toMatch(/STALE — written /);
    expect(code).toBe(2);
  });

  it("gate.sh checks an anchored run's region count, and still GRANTS the right one", async () => {
    // With anchors, page-diff cuts one region before the first anchor plus one
    // per anchor at every viewport (regionsFromAnchors), so the count is an
    // exact identity — 298/298 over the corpus this harness was cut from. Four
    // of that corpus's own reports are a section short, which reads as a
    // non-pass rather than as a region nobody measured.
    const cwd = await install();
    await writeSpec(cwd, ["home"]);
    await patchHarnessAnchors(cwd, ["Alpha", "Beta"]);

    const short = await gate(cwd, "dropped");
    expect(short.out).toMatch(/8 region\(s\), expected 9 = \(2 anchors \+ 1\) x 3 viewport\(s\)/);
    expect(short.code).toBe(2);
    expect(short.out).not.toMatch(/ALL DONE/);

    // ...and the same anchored page, complete, is GRANTED — the identity has to
    // be able to say yes, and the anchor list has to compare equal to the table.
    const ok = await install();
    await writeSpec(ok, ["home"]);
    await patchHarnessAnchors(ok, ["Alpha", "Beta"]);
    const full = await gate(ok, "ok");
    expect(full.out).toMatch(/ALL DONE \(smoke\) — 1 of 1 page\(s\) measured/);
    expect(full.code).toBe(0);
  });

  it("gate.sh refuses an ANCHORLESS run that produced regions at one viewport only", async () => {
    // The seed ships `anchors: []`, and with none page-diff falls back to each
    // page's own <section> boxes — or, with none of those, an even four-row grid
    // (splitRegions). Measured against the real page-diff on a seed harness with
    // a matrix of 4: 16 regions labelled grid-0-0 … grid-3-0, not the 4 an
    // anchors+1 identity predicts. So the anchorless shape gets no count
    // identity, and its coverage evidence is that every viewport the run claims
    // is actually represented.
    const cwd = await install();
    await writeSpec(cwd, ["home"]);

    const { code, out } = await gate(cwd, "onevw");
    expect(out).toMatch(/no region at viewport\(s\) \[834,390\] — the run covered \[1440\]/);
    expect(code).toBe(2);
    expect(out).not.toMatch(/ALL DONE/);
    // NOT the anchors identity: with zero anchors there is none to appeal to.
    expect(out).not.toMatch(/anchors \+ 1\)/);
  });

  it("gate.sh refuses a report from a narrower run than the matrix asked for", async () => {
    const cwd = await install();
    await writeSpec(cwd, ["home"]);

    const { code, out } = await gate(cwd, "narrow");
    expect(out).toMatch(/ran viewports \[1440\], harness\.json matrix is \[1440,834,390\]/);
    expect(out).toMatch(/GATE INCOMPLETE/);
    expect(code).toBe(2);
    expect(out).not.toMatch(/ALL DONE/);
  });

  it("gate.sh refuses a page name that matches nothing rather than reporting ALL DONE over zero pages", async () => {
    // Measured: `gate.sh nosuch nosuchpage` printed ALL DONE and exited 0
    // having run nothing and printed no page header. census.sh:199-209 and
    // strikes.mjs:147-156 already refuse exactly this.
    const cwd = await install();
    await writeSpec(cwd, ["home"]);

    const { code, out } = await gate(cwd, "ok", ["smoke", "nosuchpage"]);
    expect(out).toMatch(/matches no page — refusing to report ALL DONE/);
    expect(out).toMatch(/known pages: *home/);
    expect(code).toBe(2);
    expect(out).not.toMatch(/ALL DONE \(/);
    expect(out).not.toMatch(/########## /);
  });

  // --- gate.sh:53-60 — the hyphenated round tag (#738 item 4)
  //
  // Output dirs are `out-<TAG>-<page>` and next.mjs recovers the page with
  // /^out-[^-]+-(.+)$/ — the FIRST hyphen. So `gate.sh r-forms home` writes a
  // directory next.mjs reads back as the page "forms-home", and that run is
  // never counted: the round LOOKS green because next.mjs keeps scoring an
  // older report for the page you just changed. The refusal is the cheap end
  // of that, and nothing exercised it.
  it("gate.sh refuses a hyphenated round tag, before it can hide the run from next.mjs", async () => {
    const cwd = await install();
    await writeSpec(cwd, ["home"]);

    const { code, out } = await gate(cwd, "ok", ["r-forms", "home"]);
    expect(out).toMatch(/round tag must not contain a hyphen \(got 'r-forms'\)/);
    expect(code).toBe(2);
    // It refuses BEFORE the reference preflight and before any page runs, so
    // neither a REF line nor a page header can appear.
    expect(out).not.toMatch(/########## /);
    expect(out).not.toMatch(/ALL DONE/);
  });

  it("gate.sh still accepts the same round, hyphen-free — the refusal is about the tag", async () => {
    // THE CONTROL. A guard proven only to refuse is indistinguishable from a
    // gate that cannot run at all: this is the identical invocation with the
    // hyphen taken out, and it must reach ALL DONE.
    const cwd = await install();
    await writeSpec(cwd, ["home"]);

    const { code, out } = await gate(cwd, "ok", ["rforms", "home"]);
    expect(out).toMatch(/ALL DONE \(rforms\) — 1 of 1 page\(s\) measured/);
    expect(code).toBe(0);
    expect(out).not.toMatch(/must not contain a hyphen/);
  });

  // --- gate.sh:100-104 — SPEC_OPTIONAL=1 (#738 item 4)
  it("gate.sh REFUSES a page with no SPEC.md section — the state SPEC_OPTIONAL exempts", async () => {
    // The premise, stated: without the exemption this page does not run.
    const cwd = await install();
    const { code, out } = await gate(cwd, "ok");
    expect(out).toMatch(/REFUSED: no '## home' section in matching\/SPEC\.md/);
    expect(out).not.toMatch(/Running anyway/);
    expect(code).toBe(2);
  });

  it("SPEC_OPTIONAL=1 warns and runs the page anyway, for a read-only baseline", async () => {
    const cwd = await install();
    const { code, out } = await gate(cwd, "ok", ["smoke", "home"], { SPEC_OPTIONAL: "1" });
    expect(out).toMatch(/WARNING: no '## home' section in matching\/SPEC\.md/);
    expect(out).toMatch(/Running anyway because SPEC_OPTIONAL=1 \(baseline read only\)/);
    expect(out).toMatch(/Do NOT apply geometry fixes off this run/);
    // and it really RAN the page rather than only printing the warning
    expect(out).toMatch(/########## home ##########/);
    expect(out).toMatch(/ALL DONE \(smoke\) — 1 of 1 page\(s\) measured/);
    expect(code).toBe(0);
    expect(out).not.toMatch(/REFUSED/);
  });

  it("gate.sh and next.mjs agree on what counts: a mask-photos run is refused by the gate and named by the scorer", async () => {
    // THE DRIFT GUARD. census.sh's GUARD 2c records what happens when a printer
    // and its reader ask the same question twice: they drift, and a gate that
    // greens a run next.mjs then drops is the same false green one step along.
    const cwd = await install();
    await patchHarnessPages(cwd, ["other"]);
    await withAnchors(cwd, "home", ["Section A"]);
    await withAnchors(cwd, "other", ["Section A"]);
    await writeSpec(cwd, ["home", "other"]);
    // A second page with a countable report, so next.mjs gets past its
    // empty-corpus guard and the question is what it does with THIS page.
    await writeReport(cwd, "out-seed-other", allPass(CORPUS_ANCHORED));

    // expect.soft on BOTH arms deliberately: a hard assertion on the gate arm
    // short-circuits the case, and then a mutation to the shared predicate
    // looks like it broke one caller when it broke both. Removing a branch from
    // uncountable() has to redden the gate AND the scorer in one run — if only
    // one goes red they are not sharing the predicate.
    const g = await gate(cwd, "photos");
    expect.soft(g.out).toMatch(/NOT MEASURED: .*mask-photos/);
    expect.soft(g.code).toBe(2);
    expect.soft(g.out).not.toMatch(/ALL DONE \(/);

    const n = await runIn(cwd, "node", ["matching/next.mjs"]);
    expect.soft(n.out).toMatch(/home\s+\?\/6\s+NOT MEASURED/);
    expect.soft(n.code).toBe(2);
  });

  // ---------------------------------------------------------------------
  // #751. A page with NO anchors has not finished Phase 1, so a score has no
  // referent: page-diff falls back to an even four-row grid and next.mjs used
  // to divide those real passes by the imaginary `(0 + 1) x viewports`, print
  // `SCORE 12/3`, and then say "Backlog is empty". The absurd fraction would
  // have been questioned; the sentence would not.
  // ---------------------------------------------------------------------

  it("next.mjs refuses an ANCHORED page whose matrix is empty, and says which", async () => {
    // The regression this pair exists to stop. `scorable` was "has anchors",
    // and TOTALS is `(anchors + 1) * MATRIX.length` — so an anchored page with
    // `matrix: []` is 0, not null, and the sibling commit's correct move from
    // `!TOTALS[page]` to `!byKey[page]` removed the accident that had been
    // dropping it. Measured before the fix: `SCORE 8/0 regions passing` and
    // "Backlog is empty", exit 0 — the same false green, one input along.
    const cwd = await install();
    await patchHarness(cwd, { matrix: [] });
    await withAnchors(cwd, "home", ["Creative Lofts", "Residents"]);
    await writeReport(cwd, "out-smoke-home", GRID_12);

    const { code, out } = await runIn(cwd, "node", ["matching/next.mjs"]);
    // the reason must be the one that is TRUE: this page has two anchors, so
    // "no anchors" would send the operator to edit the part that was right
    expect(out).toMatch(/home\s+12 region\(s\)\s+NOT SCORABLE — matrix is empty/);
    expect(out).not.toMatch(/NOT SCORABLE — no anchors/);
    expect(code).toBe(2);
    expect(out).not.toMatch(/SCORE \d+\/0/);
    expect(out).not.toMatch(/Backlog is empty/);
  });

  it("next.mjs REFUSES to score a page with no anchors, and never calls the backlog empty", async () => {
    const cwd = await install(); // the seed ships `anchors: []` — do NOT add any
    await writeReport(cwd, "out-smoke-home", GRID_12);

    const { code, out } = await runIn(cwd, "node", ["matching/next.mjs"]);
    // The run's OWN region count is printed as EVIDENCE FOR THE REFUSAL. The
    // pass FRACTION is deliberately withheld: it is the number with no referent
    // and the number that would get quoted into a status line.
    expect(out).toMatch(/home\s+12 region\(s\)\s+NOT SCORABLE — no anchors/);
    // \s+ spans the message's own line wrap; the phrase is what matters.
    expect(out).toMatch(/have no anchors, so their regions are page-diff's own\s+fallback cut/);
    expect(out).toMatch(/NO SCORE — 0 of 1 page\(s\) can carry one/);
    expect(code).toBe(2);
    // The false green, in both of its forms.
    expect(out).not.toMatch(/Backlog is empty/);
    expect(out).not.toMatch(/12\/3/);
    // The report WAS read — this is what separates a refusal from the page
    // being silently dropped out of `latest` by a falsy denominator.
    expect(out).not.toMatch(/no parseable gate run/);
    // A crash is not a refusal.
    expect(out).not.toMatch(/Cannot find module|SyntaxError|ERR_MODULE_NOT_FOUND/);
  });

  it("an unanchored page cannot become the agenda: no grid region is ever named as work", async () => {
    const cwd = await install();
    await patchHarness(cwd, {
      pages: {
        home: { uid: "home", ref: "/", cand: "/dev/match/home", anchors: ["Section A"] },
        about: { uid: "about", ref: "/about", cand: "/dev/match/about", anchors: [] },
      },
    });
    await writeReport(cwd, "out-smoke-home", CORPUS_ANCHORED); // 5 pass / 1 fail of 6
    await writeReport(
      cwd,
      "out-smoke-about",
      GRID_12.map((r) => ({ ...r, mismatchFraction: 0.5, pass: false })),
    );

    const { code, out } = await runIn(cwd, "node", ["matching/next.mjs"]);
    expect(out).toMatch(/SCORE 5\/6 regions passing over 1 of 2 page\(s\)/);
    expect(out).toMatch(/about\s+12 region\(s\)\s+NOT SCORABLE — no anchors/);
    // THE load-bearing pair, asserted BEFORE the exit code on purpose: when
    // this regresses, the failure message should name the defect that came
    // back, not an integer that happens to change with it. `scored` sorted by pass/total, and an unanchored
    // page's ratio is not bounded by 1: a FAILING one scored 0/3 = 0.0, sorted
    // first, and next.mjs printed "NEXT: about — worst page" with an agenda of
    // grid-0-0, grid-1-0 … — instructing an agent to fix geometry against
    // regions page-diff invented. (A PASSING one scored 16/4 = 4.0, sorted
    // last, and `worst` could never name it.)
    expect(out).not.toMatch(/NEXT: about/);
    expect(out).not.toMatch(/grid-0-0/);
    expect(code).toBe(2);
  });

  it("an unscorable page's passing regions stay out of the numerator", async () => {
    // The case above has the unanchored page FAILING every region, so summing
    // over the wrong collection adds zero and nothing visible changes. The
    // numerator and the denominator are built from different collections
    // (`scored` vs `TOTALS`), and only a page that is unscorable AND passing
    // separates them: 12 invented regions, all green, over a denominator that
    // has never counted them.
    const cwd = await install();
    await patchHarness(cwd, {
      pages: {
        home: { uid: "home", ref: "/", cand: "/dev/match/home", anchors: ["Section A"] },
        about: { uid: "about", ref: "/about", cand: "/dev/match/about", anchors: [] },
      },
    });
    await writeReport(cwd, "out-smoke-home", CORPUS_ANCHORED); // 5 pass / 1 fail of 6
    await writeReport(
      cwd,
      "out-smoke-about",
      GRID_12.map((r) => ({ ...r, mismatchFraction: 0.01, pass: true })),
    );

    const { out } = await runIn(cwd, "node", ["matching/next.mjs"]);
    expect(out).toMatch(/SCORE 5\/6 regions passing over 1 of 2 page\(s\)/);
    // Measured with the numerator summed over every reporting page: SCORE 17/6.
    expect(out).not.toMatch(/SCORE 17\/6/);
    // And the general shape of that lie, not just this instance of it: a score
    // whose numerator exceeds its denominator counts regions the denominator
    // does not contain, and reads as better than perfect.
    const m = out.match(/SCORE (\d+)\/(\d+)/);
    expect(m, "no SCORE line to check").not.toBeNull();
    expect(Number(m![1]), `numerator ${m![1]} exceeds denominator ${m![2]}`).toBeLessThanOrEqual(
      Number(m![2]),
    );
    expect(out).toMatch(/about\s+12 region\(s\)\s+NOT SCORABLE — no anchors/);
  });

  it("an anchored page still scores exactly (anchors + 1) x viewports", async () => {
    const cwd = await install();
    await withAnchors(cwd, "home", ["Section A", "Section B"]);
    // 3 x 3 = 9 regions; one fails at 1440.
    const nine = [1440, 834, 390].flatMap((viewport) =>
      ["top", "Section A", "Section B"].map((label) => ({
        viewport,
        label,
        mismatchFraction: viewport === 1440 && label === "top" ? 0.5 : 0.01,
        pass: !(viewport === 1440 && label === "top"),
      })),
    );
    await writeReport(cwd, "out-smoke-home", nine);

    const { code, out } = await runIn(cwd, "node", ["matching/next.mjs"]);
    expect(out).toMatch(/SCORE 8\/9 regions passing over 1 of 1 page\(s\)/);
    expect(out).toMatch(/NEXT: home — worst page/);
    expect(out).toMatch(/@1440\s+top\s+pixels/);
    expect(code).toBe(1);
    // The refusal must not have widened into the case it exists to protect.
    expect(out).not.toMatch(/NOT SCORABLE/);
    expect(out).not.toMatch(/NO SCORE/);
  });

  it("a page that is both unanchored and unmeasured prints ?/?, never ?/null", async () => {
    const cwd = await install();
    await patchHarness(cwd, {
      pages: {
        home: { uid: "home", ref: "/", cand: "/dev/match/home", anchors: ["Section A"] },
        about: { uid: "about", ref: "/about", cand: "/dev/match/about", anchors: [] },
      },
    });
    // `home` reports in full; `about` has no out-* directory at all.
    await writeReport(
      cwd,
      "out-smoke-home",
      CORPUS_ANCHORED.map((r) => ({ ...r, mismatchFraction: 0.01, pass: true })),
    );

    const { code, out } = await runIn(cwd, "node", ["matching/next.mjs"]);
    expect(out).toMatch(/about\s+\?\/\?\s+NOT MEASURED/);
    // TOTALS is null for an unanchored page. Interpolated raw, that reads as a
    // denominator called "null" — worse than the number it replaced.
    expect(out).not.toMatch(/\?\/null/);
    expect(out).not.toMatch(/\?\/undefined/);
    expect(out).not.toMatch(/\?\/NaN/);
    expect(code).toBe(2);
  });

  it("TOTALS holds no number for a page it cannot predict", async () => {
    const cwd = await install();
    const probe = [
      "-e",
      "import('./matching/harness.mjs').then(m => console.log(JSON.stringify(m.TOTALS) + ' ' + m.scorable('home')))",
    ];

    // The ROOT, measured independently of next.mjs's guard: a consumer that
    // forgets to ask `scorable()` must not be handed a plausible-looking
    // integer. (Honest limit, on the record: `null` still coerces to 0 under
    // `+`, so it is a SIGNAL, not a barrier. The barrier is the predicate and
    // the exit-2 guard, both tested above.)
    const seeded = await runIn(cwd, "node", probe);
    expect(seeded.out.trim()).toBe('{"home":null} false');

    await withAnchors(cwd, "home", ["A", "B"]);
    const anchored = await runIn(cwd, "node", probe);
    expect(anchored.out.trim()).toBe('{"home":9} true');
  });
});

describe("what the recipe COMMITS", () => {
  /** Paths git actually tracks under the site, from git itself. */
  const tracked = (cwd: string): string[] =>
    execFileSync("git", ["ls-files"], { cwd, encoding: "utf-8" }).trim().split("\n");

  /**
   * The shipped manifest, written out by hand.
   *
   * MATCH_HARNESS_FILES is generated, and every other case in this file loops it
   * to decide what to check — so deleting a row deletes its own check and the
   * suite stays green with a file no longer installed. This list is the
   * independent side of that comparison: it has to be edited deliberately.
   */
  const MANIFEST: ReadonlyArray<[string, "recipe" | "site"]> = [
    ["matching/harness.mjs", "recipe"],
    ["matching/gate.sh", "recipe"],
    ["matching/census.sh", "recipe"],
    ["matching/next.mjs", "recipe"],
    ["matching/strikes.mjs", "recipe"],
    ["matching/build-spec.mjs", "recipe"],
    ["matching/census-count.mjs", "recipe"],
    ["matching/harness.json", "site"],
    ["matching/floors.mjs", "site"],
    ["matching/census-deviations.mjs", "site"],
    ["matching/spec-sections/_chrome.md", "site"],
    ["matching/spec-sections/_header.md", "site"],
    ["matching/LEDGER.md", "site"],
    ["src/routes/dev/match/[uid]/+page.server.ts", "recipe"],
    ["src/routes/dev/match/[uid]/+page.svelte", "recipe"],
    ["src/lib/site-pages.js", "site"],
    ["src/lib/site-pages.test.ts", "recipe"],
  ];

  it("installs exactly the manifest, with the ownership each row was given", () => {
    expect(MATCH_HARNESS_FILES.map((f) => [f.rel, f.owner])).toEqual(
      MANIFEST.map(([rel, owner]) => [rel, owner]),
    );
  });

  it("GIT TRACKS every installed file — the .gitignore block whitelists them back", async () => {
    const cwd = await install();
    const files = tracked(cwd);

    // The whole point of the negations: `matching/*` ignores the directory, and
    // every line after it puts the harness back. Every assertion elsewhere in
    // this file reads the filesystem, where an ignored file looks identical to a
    // committed one — and 13 of these 17 live under `matching/`.
    for (const [rel] of MANIFEST) {
      expect(files, `${rel} was written but not committed`).toContain(rel);
    }
    expect(files).toContain(".gitignore");
    expect(files).toContain(".prettierignore");
    expect(files).toContain("CLAUDE.md");
  });

  it("still ignores the workspace the harness generates around those files", async () => {
    const cwd = await install();
    // This list exercises ONE layer, not two. `matching/*` catches every path
    // below, including a round's OUTPUT DIRECTORY (a per-extension rule matches
    // one level and never reaches inside it) and a stray file with no listed
    // extension — so deleting the `matching/*.log|json|png` lines leaves this
    // green, measured. They are defence in depth for a future relaxation of the
    // line above, and no honest test can redden their removal while it stands;
    // #738 records that rather than papering over it with a vacuous assertion.
    const ignored = [
      "matching/out-smoke-home/report.json",
      "matching/out-smoke-home/ref-1440.png",
      "matching/scratch.txt",
      "matching/out-smoke-home.log",
      "matching/probe.json",
      "matching/x.png",
    ];
    for (const rel of ignored) {
      await mkdir(dirname(join(cwd, rel)), { recursive: true });
      await writeFile(join(cwd, rel), "x", "utf-8");
    }
    execFileSync("git", ["add", "-A"], { cwd, stdio: "ignore" });
    const files = tracked(cwd);
    for (const rel of ignored) {
      expect(files, `${rel} should have stayed ignored`).not.toContain(rel);
    }
    // …and the one JSON that is not workspace debris is still in.
    expect(files).toContain("matching/harness.json");
  });
});

/**
 * #751's migration half. @reddoorla/maintenance@0.95.0 is ALREADY PUBLISHED and
 * already installed on real sites, so a fix that only changes the template
 * reaches nobody: `planFileWrite` sees a file that matches neither the new
 * template nor any entry in an EMPTY `MATCH_HARNESS_PREVIOUS`, and returns
 * `flag` — the site keeps the broken next.mjs forever AND is told it hand-edited
 * a file it never touched.
 *
 * These tests run against the REAL shipped `MATCH_HARNESS_PREVIOUS` (no
 * `previous` injection), because the table being correct in the published
 * artifact is the thing under test.
 */
describe("a 0.95.0 install upgrades every coupled script together, or upgrades none", () => {
  const prevRoot = resolve(here, "../../scripts/match-harness-previous/0.95.0");
  const COUPLED_CHANGED = ["matching/harness.mjs", "matching/gate.sh", "matching/next.mjs"];

  /** A site holding the exact 0.95.0 bodies, committed — i.e. what a real site
   *  that ran `reddoor-maint match-harness` at 0.95.0 has on disk today. */
  async function at0950(): Promise<string> {
    const cwd = await install();
    for (const rel of COUPLED_CHANGED) {
      await writeFile(join(cwd, rel), await readFile(join(prevRoot, rel), "utf-8"), "utf-8");
    }
    execFileSync("git", ["add", "-A"], { cwd, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "as installed at 0.95.0"], { cwd, stdio: "ignore" });
    return cwd;
  }

  const templateFor = (rel: string) => {
    const f = MATCH_HARNESS_FILES.find((x) => x.rel === rel);
    if (!f) throw new Error(`no template for ${rel}`);
    return f.template;
  };

  it("upgrades an untouched 0.95.0 harness in place", async () => {
    const cwd = await at0950();

    const result = await matchHarness(
      { path: cwd },
      { ref: "https://ref.test" },
      { spawn: noopSpawn },
    );

    // GRANTS, rather than merely failing to deny. An error matcher may only
    // ever deny a green: this asymmetry is deliberate, because the coupled-set
    // demotion's own failure mode is over-refusal — if `skip` were ever treated
    // as a flag, a re-run would refuse itself and the recipe would go inert.
    expect(result.status).toBe("applied");
    for (const rel of COUPLED_CHANGED) {
      expect(await read(cwd, rel), `${rel} should have been upgraded`).toBe(templateFor(rel));
    }
    expect(result.notes).toMatch(/upgraded from a previous version/);
    expect(result.notes).not.toMatch(/differs from the shipped template/);

    // And the upgraded set actually RUNS. `next.mjs` imports `uncountable` and
    // `scorable` from harness.mjs; against a 0.95.0 harness.mjs it does not
    // degrade, it does not load at all.
    const { out } = await runIn(cwd, "node", ["matching/next.mjs"]);
    expect(out).not.toMatch(/does not provide an export named/);
    expect(out).not.toMatch(/ERR_MODULE_NOT_FOUND/);
  });

  it("leaves the WHOLE set alone when any one of its scripts was hand-edited", async () => {
    const cwd = await at0950();
    // One genuine hand edit, in one file of the set.
    await writeFile(
      join(cwd, "matching/gate.sh"),
      (await read(cwd, "matching/gate.sh")) + "\n# operator's own line\n",
      "utf-8",
    );
    execFileSync("git", ["add", "-A"], { cwd, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "hand edit"], { cwd, stdio: "ignore" });
    const beforeAll = await Promise.all(COUPLED_CHANGED.map((rel) => read(cwd, rel)));

    const result = await matchHarness(
      { path: cwd },
      { ref: "https://ref.test" },
      { spawn: noopSpawn },
    );

    // Not just gate.sh: harness.mjs and next.mjs must NOT upgrade around it.
    // gate.sh calls `harness.mjs --check-run` and next.mjs imports from it —
    // measured both ways, a partial upgrade leaves a harness that cannot run,
    // and a bricked harness is worse than an un-upgraded one.
    for (const [i, rel] of COUPLED_CHANGED.entries()) {
      expect(await read(cwd, rel), `${rel} should have been left alone`).toBe(beforeAll[i]);
    }
    expect(result.notes).toMatch(/upgrade together/);
    expect(result.notes).toMatch(/matching\/harness\.mjs/);
    expect(result.notes).toMatch(/matching\/next\.mjs/);

    // WHAT THE OPERATOR IS TOLD, which the three assertions above cannot see.
    // The set note itself names all three files, so matching those names is
    // satisfied by a false accusation too — the per-file "(hand-edited?)" note
    // is ADDITIVE. gate.sh really was hand-edited and is named. harness.mjs and
    // next.mjs were not touched; being told they were sends the operator to
    // diff two files against a template they already match.
    expect(result.notes).toContain(
      "matching/gate.sh differs from the shipped template and was left alone (hand-edited?)",
    );
    for (const rel of ["matching/harness.mjs", "matching/next.mjs"])
      expect(result.notes ?? "", `${rel} was accused of an edit it never had`).not.toContain(
        `${rel} differs from the shipped template and was left alone (hand-edited?)`,
      );
    expect(occurrences(result.notes ?? "", "(hand-edited?)")).toBe(1);
  });

  // --- what survives into `git log` (#760)
  //
  // The notes were always right; the commit message said "install" on every
  // run, including one that installed nothing. Upgrade commits are about to be
  // the COMMON case fleet-wide (0.95.1 moves every site from marker-only to
  // marker + terminator), and each one was going to be labelled a first
  // install — so a reader bisecting "when did this site's gate.sh change"
  // would find two commits claiming the harness was installed that day.
  const subjectOf = (cwd: string) =>
    execFileSync("git", ["log", "-1", "--format=%s"], { cwd }).toString().trim();
  const bodyOf = (cwd: string) =>
    execFileSync("git", ["log", "-1", "--format=%b"], { cwd }).toString().trim();

  it("commits an upgrade as an upgrade, and only a first install as an install", async () => {
    // A pristine install — the one case the old fixed message was right about.
    const fresh = await copyFixtureToTmp(pristine);
    const first = await matchHarness(
      { path: fresh },
      { ref: "https://ref.test" },
      { spawn: noopSpawn },
    );
    expect(first.status).toBe("applied");
    const installSubject = subjectOf(fresh);
    expect(installSubject).toMatch(/^feat: install the matching harness/);
    expect(installSubject).not.toMatch(/upgrade/);

    // A re-run over an existing 0.95.0 harness: three replaces, nothing written
    // for the first time.
    const cwd = await at0950();
    const result = await matchHarness(
      { path: cwd },
      { ref: "https://ref.test" },
      { spawn: noopSpawn },
    );
    expect(result.status).toBe("applied");
    const upgradeSubject = subjectOf(cwd);
    // The assertion with no coverage before this: the two messages DIFFER.
    expect(upgradeSubject).not.toBe(installSubject);
    expect(upgradeSubject).toMatch(/^chore: upgrade the matching harness/);
    expect(upgradeSubject).not.toMatch(/install/);
    // And the body names what moved, so `git log` answers the bisect question
    // without a diff.
    for (const rel of COUPLED_CHANGED) expect(bodyOf(cwd)).toContain(rel);
  });

  it("says both when one run writes a missing file AND upgrades an existing one", async () => {
    const cwd = await at0950();
    // A site record deleted by hand: absent, so it is written for the first
    // time, alongside the three script replaces.
    await rm(join(cwd, "matching/LEDGER.md"));
    execFileSync("git", ["add", "-A"], { cwd, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "operator removed the ledger"], { cwd, stdio: "ignore" });

    const result = await matchHarness(
      { path: cwd },
      { ref: "https://ref.test" },
      { spawn: noopSpawn },
    );
    expect(result.status).toBe("applied");
    expect(subjectOf(cwd)).toMatch(/^feat: install and upgrade the matching harness/);
    expect(bodyOf(cwd)).toContain("matching/LEDGER.md");
    expect(bodyOf(cwd)).toContain("matching/gate.sh");
  });
});

describe("a 0.95.1 install takes the #763 prose correction", () => {
  const prevRoot = resolve(here, "../../scripts/match-harness-previous/0.95.1");
  // The two recipe-owned files that told the operator to run a command the CLI
  // does not have. Both are AUTHORED in the generator, not copied from a site —
  // the first correction to that class, and so the first time an authored body
  // needed a shipped-history entry at all.
  const CORRECTED = ["src/routes/dev/match/[uid]/+page.server.ts", "src/lib/site-pages.test.ts"];

  it("upgrades both files in place and says so, instead of accusing the site of a hand edit", async () => {
    const cwd = await install();
    for (const rel of CORRECTED) {
      const body = await readFile(join(prevRoot, rel), "utf-8");
      // (the route file wraps the phrase across a comment line, so match the
      // command name alone)
      expect(body, `${rel}: the 0.95.1 snapshot is not the pre-change body`).toContain(
        "prismic-seed",
      );
      await writeFile(join(cwd, rel), body, "utf-8");
    }
    execFileSync("git", ["add", "-A"], { cwd, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "as installed at 0.95.1"], { cwd, stdio: "ignore" });

    const result = await matchHarness(
      { path: cwd },
      { ref: "https://ref.test" },
      { spawn: noopSpawn },
    );

    expect(result.status).toBe("applied");
    for (const rel of CORRECTED) {
      const after = await read(cwd, rel);
      expect(after, `${rel} should have been upgraded`).toBe(
        MATCH_HARNESS_FILES.find((f) => f.rel === rel)!.template,
      );
      expect(after).not.toContain("prismic-seed");
      expect(after).toContain("scripts/import/migrate.example.ts");
      expect(result.notes).toContain(`${rel} upgraded from a previous version`);
    }
    expect(result.notes ?? "").not.toContain("hand-edited?");
    // Only the two files moved; the matching/ scripts were already current.
    expect(result.notes ?? "").not.toMatch(/matching\/\S+ upgraded/);
  });
});

/**
 * next.mjs is the round protocol's step 0 and its closing advice is the first
 * thing an operator is told to run on a failing agenda. It named
 * `matching/probe-anchor-parity.mjs`, a site-specific probe the recipe never
 * installs, so on every site but the source one the advice failed
 * module-not-found (#732, #767) — and nothing asserted that a path an installed
 * script tells the operator to run is a path the recipe installs. This is that
 * assertion, over every template body, in both directions: a dangling mention
 * and a manifest rename that leaves a sibling naming the old path.
 */
describe("every matching/ script an installed template names is one the recipe installs (#732)", () => {
  const MENTION = /matching\/[A-Za-z0-9_.-]+\.(?:mjs|sh)/g;

  it("names only manifest paths", () => {
    const rels = new Set(MATCH_HARNESS_FILES.map((f) => f.rel));
    const dangling: string[] = [];
    for (const f of MATCH_HARNESS_FILES)
      for (const m of f.template.matchAll(MENTION))
        if (!rels.has(m[0])) dangling.push(`${f.rel} -> ${m[0]}`);
    expect(dangling).toEqual([]);
  });

  it("the scan actually finds the mentions (a regex miss would pass the case above vacuously)", () => {
    const found = new Set<string>();
    for (const f of MATCH_HARNESS_FILES)
      for (const m of f.template.matchAll(MENTION)) found.add(m[0]);
    // gate.sh and harness.mjs are named by several siblings; a scan that finds
    // neither is not scanning.
    expect([...found]).toEqual(
      expect.arrayContaining(["matching/gate.sh", "matching/harness.mjs"]),
    );
    expect(found.size).toBeGreaterThan(5);
  });
});

/**
 * `matching/build-spec.mjs` was INSTALLED and never once EXECUTED by anything
 * (#738 item 2): replacing its whole body with `process.exit(0)` left the suite
 * green. It assembles the Phase 1 deliverable that `gate.sh` preflights
 * against, so a broken one blocks every geometry round with the most confusing
 * failure available — a section that builds fine and then re-blocks its own
 * page at the gate.
 *
 * These run the real script inside a real installed site, through the same
 * `harness.mjs` page table gate.sh reads.
 */
describe("the installed build-spec.mjs assembles SPEC.md (#738)", () => {
  it("reports the page it has no section for, and exits 1", async () => {
    // A fresh install ships `_chrome.md` and `_header.md` and no page section,
    // so this is the state every site starts in.
    const cwd = await install();
    const { code, out } = await runIn(cwd, "node", ["matching/build-spec.mjs"]);

    expect(out).toMatch(/SPEC\.md built — 0\/1 pages, MISSING: home/);
    expect(code).toBe(1);
  });

  it("builds the page's section in, and exits 0 — the GRANT", async () => {
    const cwd = await install();
    await writeFile(
      join(cwd, "matching/spec-sections/home.md"),
      "## home\n\nThe home page's per-section spec.\n",
      "utf-8",
    );
    const { code, out } = await runIn(cwd, "node", ["matching/build-spec.mjs"]);

    expect(out).toMatch(/SPEC\.md built — 1\/1 pages/);
    expect(out).not.toMatch(/MISSING/);
    expect(code).toBe(0);

    // The assembled file, in order: the header, the shared-chrome section, then
    // the page — and the `## home` heading gate.sh's has_spec() greps for.
    const spec = await read(cwd, "matching/SPEC.md");
    expect(spec).toMatch(/^# Reference spec/);
    expect(spec).toContain("## shared chrome");
    expect(spec).toContain("## home");
    expect(spec).toContain("The home page's per-section spec.");
    expect(spec.indexOf("## shared chrome")).toBeLessThan(spec.indexOf("## home"));
  });

  it("warns when a section does not open with its own heading — gate.sh would refuse it", async () => {
    // Builds fine, then re-blocks its own page at the gate. The warning is the
    // only thing standing between that and a very confusing round.
    const cwd = await install();
    await writeFile(
      join(cwd, "matching/spec-sections/home.md"),
      "## homepage\n\nHeading does not match the page key.\n",
      "utf-8",
    );
    const { out } = await runIn(cwd, "node", ["matching/build-spec.mjs"]);

    expect(out).toMatch(/does not open with a '## home' heading/);
    expect(out).toMatch(/gate\.sh will still refuse this page/);
  });
});
