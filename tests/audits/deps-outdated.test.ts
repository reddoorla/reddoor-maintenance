import { describe, it, expect } from "vitest";
import { mkdtemp, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scanOutdated } from "../../src/audits/deps-outdated.js";
import type { SpawnFn, SpawnResult } from "../../src/audits/util/spawn.js";

async function siteDir(withLock: boolean): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "reddoor-outdated-"));
  await writeFile(join(dir, "package.json"), "{}", "utf-8");
  if (withLock) await writeFile(join(dir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n", "utf-8");
  return dir;
}

function spawnStub(handlers: { install?: SpawnResult; outdated?: SpawnResult }): {
  spawn: SpawnFn;
  calls: string[][];
} {
  const calls: string[][] = [];
  const spawn: SpawnFn = async (cmd, args) => {
    calls.push([cmd, ...args]);
    if (args[0] === "install") return handlers.install ?? { code: 0, stdout: "", stderr: "" };
    if (args[0] === "outdated") return handlers.outdated ?? { code: 0, stdout: "{}", stderr: "" };
    throw new Error(`unexpected spawn: ${cmd} ${args.join(" ")}`);
  };
  return { spawn, calls };
}

describe("scanOutdated", () => {
  it("returns null (and runs no pnpm) when there is no pnpm-lock.yaml", async () => {
    const dir = await siteDir(false);
    const { spawn, calls } = spawnStub({});
    expect(await scanOutdated(dir, spawn)).toBeNull();
    expect(calls).toEqual([]);
  });

  it("returns null when the frozen-lockfile install fails (stale lockfile), without running outdated", async () => {
    const dir = await siteDir(true);
    const { spawn, calls } = spawnStub({
      install: { code: 1, stdout: "", stderr: "ERR_PNPM_OUTDATED_LOCKFILE" },
    });
    expect(await scanOutdated(dir, spawn)).toBeNull();
    expect(calls.some((c) => c.includes("--frozen-lockfile"))).toBe(true);
    expect(calls.some((c) => c.includes("outdated"))).toBe(false);
  });

  it("counts outdated packages and major-behind from pnpm outdated --json", async () => {
    const dir = await siteDir(true);
    const outdatedJson = JSON.stringify({
      svelte: { current: "5.0.0", latest: "5.55.10" }, // minor behind
      vite: { current: "5.4.0", latest: "6.0.1" }, // major behind
      eslint: { current: "9.0.0", latest: "9.0.1" }, // patch behind
    });
    // pnpm outdated exits non-zero when there ARE outdated deps — not an error.
    const { spawn } = spawnStub({ outdated: { code: 1, stdout: outdatedJson, stderr: "" } });
    expect(await scanOutdated(dir, spawn)).toEqual({
      outdated: 3,
      major: 1,
      behind: ["vite@5"],
      held: [],
    });
  });

  it("marks the counts presetUnread only when the holds were read without the org preset (#1953)", async () => {
    const dir = await siteDir(true);
    const outdatedJson = JSON.stringify({ typescript: { current: "6.0.2", latest: "7.0.2" } });
    const run = (holds: {
      caps: Map<string, string>;
      nodeMajor: number | null;
      presetUnread?: boolean;
    }) =>
      scanOutdated(
        dir,
        spawnStub({ outdated: { code: 1, stdout: outdatedJson, stderr: "" } }).spawn,
        holds,
      );
    expect(await run({ caps: new Map(), nodeMajor: null, presetUnread: true })).toMatchObject({
      presetUnread: true,
      behind: ["typescript@6"],
    });
    expect(await run({ caps: new Map(), nodeMajor: null })).not.toHaveProperty("presetUnread");
  });

  it("returns zero counts when pnpm outdated reports nothing", async () => {
    const dir = await siteDir(true);
    const { spawn } = spawnStub({ outdated: { code: 0, stdout: "{}", stderr: "" } });
    expect(await scanOutdated(dir, spawn)).toEqual({ outdated: 0, major: 0, behind: [], held: [] });
  });

  it("names each package a major behind as name@installed-major, sorted (P1-78a)", async () => {
    const dir = await siteDir(true);
    const outdatedJson = JSON.stringify({
      vite: { current: "5.4.0", latest: "7.0.1" },
      "@sveltejs/kit": { current: "^2.8.0", latest: "3.0.0" },
      svelte: { current: "5.0.0", latest: "5.55.10" },
    });
    const { spawn } = spawnStub({ outdated: { code: 1, stdout: outdatedJson, stderr: "" } });
    expect(await scanOutdated(dir, spawn)).toEqual({
      outdated: 3,
      major: 2,
      behind: ["@sveltejs/kit@2", "vite@5"],
      held: [],
    });
  });

  it("returns null when pnpm outdated output isn't parseable JSON", async () => {
    const dir = await siteDir(true);
    const { spawn } = spawnStub({ outdated: { code: 1, stdout: "not json", stderr: "" } });
    expect(await scanOutdated(dir, spawn)).toBeNull();
  });

  it("returns null (degrades, does not throw) when a pnpm spawn rejects — timeout / missing binary", async () => {
    const dir = await siteDir(true);
    const spawn: SpawnFn = async () => {
      throw new Error("spawn ETIMEDOUT");
    };
    await expect(scanOutdated(dir, spawn)).resolves.toBeNull();
  });

  it("skips the cold install when node_modules already exists", async () => {
    const dir = await siteDir(true);
    await mkdir(join(dir, "node_modules"), { recursive: true });
    const { spawn, calls } = spawnStub({ outdated: { code: 0, stdout: "{}", stderr: "" } });
    await scanOutdated(dir, spawn);
    expect(calls.some((c) => c.includes("install"))).toBe(false);
    expect(calls.some((c) => c.includes("outdated"))).toBe(true);
  });
});
