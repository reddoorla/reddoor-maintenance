import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawn, spawnSync } from "node:child_process";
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
  const LOCK = "cockpit/.svelte-kit/tests-build.lock";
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

  it("a build newer than every source is fresh, and nothing is built", () => {
    const build = vi.fn();
    ensureBuilt(root, build);
    expect(build).not.toHaveBeenCalled();
    expect(existsSync(join(root, LOCK)), "the lock is released").toBe(false);
  });

  it.each(["src/a.ts", "cockpit/src/routes/+page.svelte", "pnpm-lock.yaml"])(
    "a newer %s makes it stale",
    (f) => {
      at(f, 3_000);
      expect(buildIsFresh(root)).toBe(false);
    },
  );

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
    expect(existsSync(join(root, LOCK))).toBe(false);
  });

  it("a build killed before its manifest was written is not a build", () => {
    rmSync(join(root, MANIFEST));
    expect(buildIsFresh(root)).toBe(false);
  });

  it("a second run waits for the first, and does not build again (#2129)", async () => {
    rmSync(join(root, ENTRY));
    // The first run: another process holds the lock, writes the build 600 ms later, then lets go.
    const first = spawn(process.execPath, [
      "-e",
      `const fs = require("fs");
       fs.writeFileSync(${JSON.stringify(join(root, LOCK))}, String(process.pid));
       console.log("held");
       setTimeout(() => {
         fs.writeFileSync(${JSON.stringify(join(root, ENTRY))}, "built");
         fs.rmSync(${JSON.stringify(join(root, LOCK))});
       }, 600);`,
    ]);
    await new Promise((r) => first.stdout.once("data", r));
    const build = vi.fn();
    ensureBuilt(root, build);
    expect(build).not.toHaveBeenCalled();
    expect(existsSync(join(root, ENTRY))).toBe(true);
  });

  it("a lock left by a process that is gone is taken over", () => {
    rmSync(join(root, ENTRY));
    const gone = spawnSync(process.execPath, ["-e", ""]).pid;
    writeFileSync(join(root, LOCK), String(gone));
    const build = vi.fn();
    ensureBuilt(root, build, 2_000);
    expect(build).toHaveBeenCalledOnce();
  });

  it("several runs that find a dead run's lock at once build one at a time", async () => {
    const gone = spawnSync(process.execPath, ["-e", ""]).pid;
    const helper = join(import.meta.dirname, "../_helpers/cockpit-build.ts");
    const log = join(root, "log");
    // Each run's build holds a marker of its own, so a second build at the same time is seen.
    const run = `
      const { ensureBuilt } = await import(${JSON.stringify(helper)});
      const fs = await import("node:fs");
      const busy = ${JSON.stringify(join(root, "busy"))};
      while (Date.now() < Number(process.argv[1])) {}
      ensureBuilt(${JSON.stringify(root)}, () => {
        let mine = true;
        try { fs.writeFileSync(busy, "", { flag: "wx" }); } catch { mine = false; }
        fs.appendFileSync(${JSON.stringify(log)}, mine ? "alone\\n" : "TOGETHER\\n");
        const end = Date.now() + 40;
        while (Date.now() < end) {}
        if (mine) fs.rmSync(busy);
      });`;
    for (let trial = 0; trial < 8; trial++) {
      rmSync(join(root, ENTRY), { force: true });
      writeFileSync(join(root, LOCK), String(gone));
      const start = String(Date.now() + 700);
      const codes = await Promise.all(
        [1, 2, 3].map(
          () =>
            new Promise((done) =>
              spawn(process.execPath, ["--input-type=module", "-e", run, start], {
                stdio: ["ignore", "ignore", "inherit"],
              }).once("exit", done),
            ),
        ),
      );
      expect(codes).toEqual([0, 0, 0]);
    }
    expect(readFileSync(log, "utf8").trim().split("\n")).toEqual(Array(24).fill("alone"));
  }, 60_000);

  it("a lock held past the wait fails with its holder named, and is left in place", () => {
    writeFileSync(join(root, LOCK), String(process.pid));
    expect(() => ensureBuilt(root, vi.fn(), 300)).toThrow(`another run (pid ${process.pid})`);
    expect(existsSync(join(root, LOCK))).toBe(true);
  });
});
