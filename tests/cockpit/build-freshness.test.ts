import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildIsFresh, ensureBuilt } from "../_helpers/cockpit-build.js";

/** The browser suite's build check: when it rebuilds (#1744), and one build at a time (#2129). */
describe("the cockpit test build", () => {
  let root: string;
  const ENTRY = "cockpit/.svelte-kit/output/server/index.js";
  const MANIFEST = "cockpit/.svelte-kit/output/server/manifest.js";
  const LOCK = "cockpit/.svelte-kit/tests-build.lock.db";
  const at = (rel: string, seconds: number) => utimesSync(join(root, rel), seconds, seconds);
  const put = (rel: string) => {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), "x");
    at(rel, 1_000);
  };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "cockpit-build-"));
    for (const f of [
      "vite.cockpit.config.ts",
      "package.json",
      "pnpm-lock.yaml",
      "cockpit/tsconfig.json",
      "cockpit/src/routes/gone/+page.svelte",
      "cockpit/src/routes/+page.svelte",
      "src/a.ts",
      ENTRY,
      MANIFEST,
    ])
      put(f);
    for (const d of ["src", "cockpit/src/routes/gone", "cockpit/src/routes", "cockpit/src"])
      at(d, 1_000);
    at(ENTRY, 2_000);
    at(MANIFEST, 2_000);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  /** Another process that holds the lock, then runs `then`. */
  const holder = async (then: string) => {
    mkdirSync(dirname(join(root, LOCK)), { recursive: true });
    const run = spawn(process.execPath, [
      "-e",
      `const fs = require("fs");
       const { DatabaseSync } = require("node:sqlite");
       globalThis.lock = new DatabaseSync(${JSON.stringify(join(root, LOCK))});
       globalThis.lock.exec("BEGIN EXCLUSIVE");
       console.log("held");
       ${then}`,
    ]);
    await new Promise((r) => run.stdout.once("data", r));
    return run;
  };

  it("a build newer than every source is fresh, and nothing is built", () => {
    const build = vi.fn();
    ensureBuilt(root, build);
    expect(build).not.toHaveBeenCalled();
  });

  it.each([
    "src/a.ts",
    "cockpit/src/routes/+page.svelte",
    "pnpm-lock.yaml",
    "package.json",
    "vite.cockpit.config.ts",
    "cockpit/tsconfig.json",
  ])("a newer %s makes it stale", (f) => {
    at(f, 3_000);
    expect(buildIsFresh(root)).toBe(false);
  });

  it("a deleted source file makes it stale, though no remaining file is newer (#1744)", () => {
    rmSync(join(root, "cockpit/src/routes/gone/+page.svelte"));
    expect(buildIsFresh(root)).toBe(false);
  });

  it("a deleted source directory makes it stale (#1744)", () => {
    rmSync(join(root, "cockpit/src/routes/gone"), { recursive: true });
    expect(buildIsFresh(root)).toBe(false);
  });

  it("a missing build is built, and a build that throws releases the lock", () => {
    rmSync(join(root, ENTRY));
    const boom = () => {
      throw new Error("boom");
    };
    expect(() => ensureBuilt(root, boom)).toThrow("boom");
    const build = vi.fn();
    ensureBuilt(root, build, 100);
    expect(build).toHaveBeenCalledOnce();
  });

  it("a build killed before its manifest was written is not a build", () => {
    rmSync(join(root, MANIFEST));
    expect(buildIsFresh(root)).toBe(false);
  });

  it("a second run waits for the first, and does not build again (#2129)", async () => {
    rmSync(join(root, ENTRY));
    // The first run: another process holds the lock, writes the build 600 ms later, then lets go.
    await holder(`setTimeout(() => {
      fs.writeFileSync(${JSON.stringify(join(root, ENTRY))}, "built");
      process.exit();
    }, 600);`);
    const build = vi.fn();
    ensureBuilt(root, build);
    expect(build).not.toHaveBeenCalled();
    expect(existsSync(join(root, ENTRY))).toBe(true);
  });

  it("a run that is killed while it builds leaves no lock", async () => {
    rmSync(join(root, ENTRY));
    const run = await holder("setInterval(() => {}, 1000);");
    run.kill("SIGKILL");
    const build = vi.fn();
    ensureBuilt(root, build, 5_000);
    expect(build).toHaveBeenCalledOnce();
  });

  it("several runs that start at once build one at a time", async () => {
    const helper = join(import.meta.dirname, "../_helpers/cockpit-build.ts");
    const [log, busy, go] = ["log", "busy", "go"].map((f) => join(root, f));
    rmSync(join(root, ENTRY));
    // Each run waits for the go file, not for a time: the weekly time-travel run moves this process's
    // clock and not its children's. Each build holds a marker, so a second one beside it is seen; none
    // writes the entry, so every run builds.
    const run = `
      const { ensureBuilt } = await import(${JSON.stringify(helper)});
      const fs = await import("node:fs");
      const wait = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
      console.log("ready");
      while (!fs.existsSync(${JSON.stringify(go)})) wait(5);
      ensureBuilt(${JSON.stringify(root)}, () => {
        let alone = true;
        try { fs.writeFileSync(${JSON.stringify(busy)}, "", { flag: "wx" }); } catch { alone = false; }
        fs.appendFileSync(${JSON.stringify(log)}, alone ? "alone\\n" : "TOGETHER\\n");
        wait(100);
        if (alone) fs.rmSync(${JSON.stringify(busy)});
      });`;
    const runs = [1, 2, 3, 4].map(() =>
      spawn(process.execPath, ["--input-type=module", "-e", run], {
        stdio: ["ignore", "pipe", "inherit"],
      }),
    );
    try {
      const ends = runs.map((p) => new Promise((r) => p.once("exit", r)));
      const ready = runs.map((p) => new Promise((r) => p.stdout.once("data", r)));
      // One that dies early is let past here, and fails below.
      await Promise.all(runs.map((_, i) => Promise.race([ready[i], ends[i]])));
      writeFileSync(go!, "");
      expect(await Promise.all(ends)).toEqual([0, 0, 0, 0]);
    } finally {
      for (const p of runs) p.kill("SIGKILL");
    }
    expect(readFileSync(log!, "utf8").trim().split("\n")).toEqual(Array(4).fill("alone"));
  }, 30_000);

  it("a lock held past the wait fails and says so", async () => {
    const run = await holder("setInterval(() => {}, 1000);");
    expect(() => ensureBuilt(root, vi.fn(), 300)).toThrow("another run has been building");
    run.kill("SIGKILL");
  });

  it("a damaged lock file is reported as one, not as another run", () => {
    mkdirSync(dirname(join(root, LOCK)), { recursive: true });
    writeFileSync(
      join(root, LOCK),
      "not a database, and long enough to be read as a header".repeat(20),
    );
    expect(() => ensureBuilt(root, vi.fn(), 300)).toThrow("file is not a database");
  });
});
