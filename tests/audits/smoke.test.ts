import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  smokeAudit,
  summarizeSmokeFailure,
  formatUnmeasuredSmokeSummary,
  isUnmeasuredSmoke,
  SMOKE_TIMEOUT_MS,
  SMOKE_UNMEASURED_PREFIX,
  SMOKE_BUILD_TIMEOUT_MS,
} from "../../src/audits/smoke.js";
import { SpawnTimeoutError } from "../../src/audits/util/spawn.js";
import { PORT_ATTEMPTS } from "../../src/util/port-retry.js";
import type { SpawnFn } from "../../src/audits/util/spawn.js";

const NOW = new Date("2026-07-06T00:00:00.000Z");

/** A site checkout with a real `package.json` carrying a `test:smoke` script —
 *  the audit reads this from disk (R3.2) before ever spawning `pnpm`, so the
 *  pass/fail/ENOENT-skip tests below need a real file on disk, not the fake
 *  `/tmp/acme` path (mirrors deps.test.ts's mkdtemp-fixture pattern). Defaults
 *  to an ALREADY-INSTALLED checkout (a node_modules dir) so the suite-behavior
 *  tests skip the install step; pass `installed: false` to exercise the
 *  fresh-clone install path. */
async function siteWithSmokeScript(installed = true): Promise<{ path: string; name: string }> {
  const dir = await mkdtemp(join(tmpdir(), "reddoor-smoke-"));
  await writeFile(
    join(dir, "package.json"),
    JSON.stringify({ name: "acme", scripts: { "test:smoke": "playwright test smoke" } }),
    "utf-8",
  );
  if (installed) await mkdir(join(dir, "node_modules"), { recursive: true });
  return { path: dir, name: "acme" };
}

describe("audits/smoke", () => {
  it("passes when `pnpm test:smoke` exits 0 and writes a fresh checkedAt", async () => {
    const site = await siteWithSmokeScript();
    let cmd = "";
    let args: readonly string[] = [];
    let cwd: string | undefined;
    let timeoutMs: number | undefined;
    let smokePort: string | undefined;
    const spawn: SpawnFn = async (c, a, opts) => {
      cmd = c;
      args = a;
      cwd = opts?.cwd;
      timeoutMs = opts?.timeoutMs;
      smokePort = opts?.env?.REDDOOR_SMOKE_PORT;
      return { code: 0, stdout: "", stderr: "" };
    };
    const r = await smokeAudit({ site, spawn, now: NOW });
    expect(cmd).toBe("pnpm");
    expect(args).toEqual(["test:smoke"]);
    expect(cwd).toBe(site.path);
    // The suite runs on the shipped budget — Playwright cold-boots the site's dev
    // server AND installs chromium inside it. The value itself is asserted once, in
    // "the budget clears the measured cost of the slowest fleet suite" below.
    expect(timeoutMs).toBe(SMOKE_TIMEOUT_MS);
    // Free-port hardening (the a11y --strictPort treatment): a numeric port is passed.
    expect(Number(smokePort)).toBeGreaterThan(0);
    expect(r.audit).toBe("smoke");
    expect(r.status).toBe("pass");
    expect(r.details).toEqual({ ok: "pass", checkedAt: NOW.toISOString() });
  });

  it("runs `svelte-kit sync` before the suite so playwright can resolve tsconfig", async () => {
    // playwright.config.ts resolves tsconfig.json, which extends the GENERATED
    // ./.svelte-kit/tsconfig.json. On a fresh clone that file does not exist and
    // no fleet repo has a `prepare` script, so Playwright died loading its config
    // before running a single test — silently failing 9 of 11 live sites.
    const site = await siteWithSmokeScript();
    const calls: Array<{ cmd: string; args: readonly string[] }> = [];
    const spawn: SpawnFn = async (c, a) => {
      calls.push({ cmd: c, args: a });
      return { code: 0, stdout: "", stderr: "" };
    };
    const r = await smokeAudit({ site, spawn, now: NOW });
    const sync = calls.findIndex((c) => c.args.includes("svelte-kit"));
    const suite = calls.findIndex((c) => c.args.includes("test:smoke"));
    expect(sync, "svelte-kit sync was never spawned").toBeGreaterThanOrEqual(0);
    expect(calls[sync]?.args).toEqual(["exec", "svelte-kit", "sync"]);
    expect(sync).toBeLessThan(suite);
    expect(r.status).toBe("pass");
  });

  it("tolerates a failing sync — a non-SvelteKit site still runs its suite", async () => {
    const site = await siteWithSmokeScript();
    const spawn: SpawnFn = async (_c, a) =>
      a.includes("svelte-kit")
        ? { code: 1, stdout: "", stderr: "command not found" }
        : { code: 0, stdout: "", stderr: "" };
    const r = await smokeAudit({ site, spawn, now: NOW });
    expect(r.status).toBe("pass");
    expect(r.details).toEqual({ ok: "pass", checkedAt: NOW.toISOString() });
  });

  it("does not let a sync ENOENT crash the audit", async () => {
    const site = await siteWithSmokeScript();
    const spawn: SpawnFn = async (_c, a) => {
      if (a.includes("svelte-kit")) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return { code: 0, stdout: "", stderr: "" };
    };
    const r = await smokeAudit({ site, spawn, now: NOW });
    expect(r.status).toBe("pass");
  });

  it("installs deps (frozen) on a fresh clone before running the suite", async () => {
    const site = await siteWithSmokeScript(false); // no node_modules
    const calls: Array<{ cmd: string; args: readonly string[]; cwd: string | undefined }> = [];
    const spawn: SpawnFn = async (c, a, opts) => {
      calls.push({ cmd: c, args: a, cwd: opts?.cwd });
      return { code: 0, stdout: "", stderr: "" };
    };
    const r = await smokeAudit({ site, spawn, now: NOW });
    expect(calls[0]?.cmd).toBe("pnpm");
    expect(calls[0]?.args).toEqual(["install", "--frozen-lockfile"]);
    expect(calls[0]?.cwd).toBe(site.path);
    // sync sits between install and the suite: it needs the deps installed, and
    // the suite needs the tsconfig it generates.
    expect(calls[1]?.args).toEqual(["exec", "svelte-kit", "sync"]);
    expect(calls[2]?.args).toEqual(["test:smoke"]);
    expect(r.status).toBe("pass");
  });

  it("skips (no false fail) when the fresh-clone install fails", async () => {
    const site = await siteWithSmokeScript(false);
    const calls: string[][] = [];
    const spawn: SpawnFn = async (_c, a) => {
      calls.push([...a]);
      return { code: 1, stdout: "", stderr: "lockfile drift" };
    };
    const r = await smokeAudit({ site, spawn, now: NOW });
    expect(r.status).toBe("skip");
    expect(r.details).toBeUndefined();
    // frozen install + one unfrozen retry attempted; the suite never ran.
    expect(calls).toEqual([["install", "--frozen-lockfile"], ["install"]]);
  });

  it("does not install when node_modules already exists", async () => {
    const site = await siteWithSmokeScript(true); // node_modules present
    const calls: string[][] = [];
    const spawn: SpawnFn = async (_c, a) => {
      calls.push([...a]);
      return { code: 0, stdout: "", stderr: "" };
    };
    const r = await smokeAudit({ site, spawn, now: NOW });
    // sync + suite, no install. sync still runs on a warm checkout: node_modules
    // can exist while .svelte-kit does not, and sync is idempotent.
    expect(calls).toEqual([["exec", "svelte-kit", "sync"], ["test:smoke"]]);
    expect(calls.some((a) => a[0] === "install")).toBe(false);
    expect(r.status).toBe("pass");
  });

  it("fails when the smoke suite exits non-zero", async () => {
    const site = await siteWithSmokeScript();
    const spawn: SpawnFn = async () => ({ code: 1, stdout: "", stderr: "1 test failed" });
    const r = await smokeAudit({ site, spawn, now: NOW });
    expect(r.status).toBe("fail");
    expect(r.details).toEqual({ ok: "fail", checkedAt: NOW.toISOString() });
    expect(r.summary).toMatch(/failed/i);
  });

  // Regression: Playwright writes its failure report to STDOUT; the old code read
  // only stderr.slice(0,200), which on the fleet run captured a `[WebServer] npm
  // warn …` line and threw away WHICH test failed — leaving the operator blind.
  it("surfaces the failing Playwright test + assertion from stdout, not stderr noise", async () => {
    const site = await siteWithSmokeScript();
    const stdout = [
      "Running 2 tests using 1 worker",
      "",
      "  1) [chromium] › tests/smoke/pages.spec.ts:94:1 › 404 page renders the custom error component",
      "",
      "    Error: expect(received).toBe(expected)",
      "    Expected: 404",
      "    Received: 200",
      "",
      "  1 failed",
      "  1 passed (7s)",
    ].join("\n");
    const spawn: SpawnFn = async () => ({
      code: 1,
      stdout,
      stderr: '[WebServer] npm warn Unknown env config "manage-package-manager-versions".',
    });
    const r = await smokeAudit({ site, spawn, now: NOW });
    expect(r.status).toBe("fail");
    expect(r.summary).toContain("404 page renders the custom error component");
    expect(r.summary).toContain("Received: 200");
    expect(r.summary).toContain("1 failed");
    expect(r.summary).not.toContain("npm warn");
  });

  it("falls back to stderr when stdout carries no reporter output (crash before run)", async () => {
    const site = await siteWithSmokeScript();
    const spawn: SpawnFn = async () => ({
      code: 1,
      stdout: "",
      stderr: "Error: Cannot find module '@playwright/test'",
    });
    const r = await smokeAudit({ site, spawn, now: NOW });
    expect(r.summary).toContain("@playwright/test");
  });

  it("skips (no details) when pnpm is not available (ENOENT)", async () => {
    const site = await siteWithSmokeScript();
    const spawn: SpawnFn = async () => {
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    };
    const r = await smokeAudit({ site, spawn, now: NOW });
    expect(r.status).toBe("skip");
    expect(r.details).toBeUndefined();
  });

  // R3.2: a site whose package.json has no `test:smoke` script has simply not
  // adopted the suite yet — that's a skip (amber/unknown), NOT a fail (red).
  it("skips (no details) when the site's package.json has no test:smoke script", async () => {
    const dir = await mkdtemp(join(tmpdir(), "reddoor-smoke-noscript-"));
    await writeFile(
      join(dir, "package.json"),
      JSON.stringify({ name: "acme", scripts: { build: "vite build" } }),
      "utf-8",
    );
    let spawnCalled = false;
    const spawn: SpawnFn = async () => {
      spawnCalled = true;
      return { code: 0, stdout: "", stderr: "" };
    };
    const r = await smokeAudit({ site: { path: dir, name: "acme" }, spawn, now: NOW });
    expect(r.status).toBe("skip");
    expect(r.details).toBeUndefined();
    expect(r.summary).toMatch(/test:smoke/i);
    expect(spawnCalled).toBe(false);
  });

  // Same bucket as the missing-script case above: a checkout with no
  // package.json at all can't be told apart from "hasn't adopted the suite".
  it("skips (no details) when the site has no package.json at all", async () => {
    const dir = await mkdtemp(join(tmpdir(), "reddoor-smoke-nopkg-"));
    let spawnCalled = false;
    const spawn: SpawnFn = async () => {
      spawnCalled = true;
      return { code: 0, stdout: "", stderr: "" };
    };
    const r = await smokeAudit({ site: { path: dir, name: "acme" }, spawn, now: NOW });
    expect(r.status).toBe("skip");
    expect(r.details).toBeUndefined();
    expect(spawnCalled).toBe(false);
  });
});

describe("summarizeSmokeFailure", () => {
  const ESC = String.fromCharCode(27);

  it("strips ANSI color codes from the extracted failure", () => {
    const stdout = [
      `  ${ESC}[31m1) [chromium] › pages.spec.ts:73:5 › / (home) loads with no console errors${ESC}[39m`,
      `    ${ESC}[31mError: console errors on /${ESC}[39m`,
      `  ${ESC}[31m1 failed${ESC}[39m`,
    ].join("\n");
    const out = summarizeSmokeFailure(stdout, "");
    expect(out).not.toContain(ESC);
    expect(out).toContain("home) loads with no console errors");
    expect(out).toContain("1 failed");
  });

  it("returns a sentinel when neither stream carries anything useful", () => {
    expect(summarizeSmokeFailure("", "")).toBe("no reporter output");
  });
});

describe("audits/smoke — a timeout is not a verdict", () => {
  /** The budget must clear the slowest suite the fleet actually runs, with margin.
   *  4m57s is reddoor-website's own `Smoke test` step on a 2-core GitHub runner with
   *  chromium pre-installed and node_modules warm (run 32413378638, 2026-08-20); the
   *  fleet path additionally installs chromium and syncs a fresh clone INSIDE this
   *  budget. The old 5m00s left three seconds and killed two sites for four nights.
   *
   *  This is the single assertion on the shipped constant. */
  it("the budget clears the measured cost of the slowest fleet suite", () => {
    const MEASURED_WARM_RUN_MS = 297_000; // 4m57s, reddoor-website CI
    expect(SMOKE_TIMEOUT_MS).toBeGreaterThan(MEASURED_WARM_RUN_MS * 2);
    // Still well inside fleet-smoke.yml's 90-minute step backstop, so a wedged
    // suite is killed by THIS budget and named, not by the runner and anonymous.
    expect(SMOKE_TIMEOUT_MS).toBeLessThan(90 * 60_000);
  });

  it("reports a timed-out suite as NOT MEASURED rather than a failing suite", async () => {
    const site = await siteWithSmokeScript();
    const spawn: SpawnFn = async (_c, a) => {
      if (a[0] === "test:smoke") throw new SpawnTimeoutError("pnpm", SMOKE_TIMEOUT_MS);
      return { code: 0, stdout: "", stderr: "" };
    };
    const r = await smokeAudit({ site, spawn, now: NOW });
    expect(r.status).toBe("fail");
    expect(r.summary.startsWith(SMOKE_UNMEASURED_PREFIX)).toBe(true);
    expect(r.summary).toContain("15m");
    expect(isUnmeasuredSmoke(r)).toBe(true);
  });

  it("leaves `details` unset on a timeout, so the prior verdict is kept", async () => {
    // The write-back gate is `hasSmokeResult`, which keys on details.checkedAt. A
    // timeout learned nothing, so it must not overwrite a real prior result with a
    // fabricated fail — the same contract the pnpm-install path already honours.
    const site = await siteWithSmokeScript();
    const spawn: SpawnFn = async (_c, a) => {
      if (a[0] === "test:smoke") throw new SpawnTimeoutError("pnpm", SMOKE_TIMEOUT_MS);
      return { code: 0, stdout: "", stderr: "" };
    };
    const r = await smokeAudit({ site, spawn, now: NOW });
    expect(r.details).toBeUndefined();
  });

  it("a suite that RAN and failed is still a normal fail, not NOT MEASURED", async () => {
    // The distinction this whole change rests on: a real finding about the site must
    // not be swallowed by the unmeasured path, or the alarm would cry wolf nightly.
    const site = await siteWithSmokeScript();
    const spawn: SpawnFn = async (_c, a) =>
      a[0] === "test:smoke"
        ? { code: 1, stdout: "  1) [chromium] › a.spec.ts:1:1 › boom\n  1 failed", stderr: "" }
        : { code: 0, stdout: "", stderr: "" };
    const r = await smokeAudit({ site, spawn, now: NOW });
    expect(r.status).toBe("fail");
    expect(isUnmeasuredSmoke(r)).toBe(false);
    expect(r.details).toEqual({ ok: "fail", checkedAt: NOW.toISOString() });
  });
});

describe("audits/smoke — a port taken on every attempt is not a verdict (#1658)", () => {
  /** vite's `--strictPort` refusal, naming the port the audit passed in. */
  const collision = (port: string | undefined) => ({
    code: 1,
    stdout: "",
    stderr: `error when starting dev server:\nError: Port ${port} is already in use`,
  });

  it("reports a collision on every attempt as NOT MEASURED, with no details", async () => {
    const site = await siteWithSmokeScript();
    const ports: string[] = [];
    const spawn: SpawnFn = async (_c, a, opts) => {
      if (a[0] !== "test:smoke") return { code: 0, stdout: "", stderr: "" };
      ports.push(opts!.env!.REDDOOR_SMOKE_PORT!);
      return collision(opts?.env?.REDDOOR_SMOKE_PORT);
    };
    const r = await smokeAudit({ site, spawn, now: NOW });
    // Every attempt ran and collided: the suite itself never started.
    expect(ports.length).toBe(PORT_ATTEMPTS);
    expect(r.status).toBe("fail");
    expect(r.details).toBeUndefined();
    expect(r.summary.startsWith(SMOKE_UNMEASURED_PREFIX)).toBe(true);
    expect(r.summary).toContain(`port ${ports.at(-1)}`);
    expect(isUnmeasuredSmoke(r)).toBe(true);
  });

  it("one collision then a run still measures the site", async () => {
    const site = await siteWithSmokeScript();
    let runs = 0;
    const spawn: SpawnFn = async (_c, a, opts) => {
      if (a[0] !== "test:smoke") return { code: 0, stdout: "", stderr: "" };
      runs += 1;
      return runs === 1
        ? collision(opts?.env?.REDDOOR_SMOKE_PORT)
        : { code: 1, stdout: "  1) [chromium] › a.spec.ts:1:1 › boom\n  1 failed", stderr: "" };
    };
    const r = await smokeAudit({ site, spawn, now: NOW });
    expect(runs).toBe(2);
    expect(r.details).toEqual({ ok: "fail", checkedAt: NOW.toISOString() });
    expect(isUnmeasuredSmoke(r)).toBe(false);
  });

  it("a collision on a port the audit did not pick is the suite's own failure", async () => {
    // HMR's websocket, say: not retried, and a real verdict about the site.
    const site = await siteWithSmokeScript();
    const spawn: SpawnFn = async (_c, a) =>
      a[0] === "test:smoke" ? collision("24678") : { code: 0, stdout: "", stderr: "" };
    const r = await smokeAudit({ site, spawn, now: NOW });
    expect(r.details).toEqual({ ok: "fail", checkedAt: NOW.toISOString() });
    expect(isUnmeasuredSmoke(r)).toBe(false);
  });
});

describe("formatUnmeasuredSmokeSummary", () => {
  // PROVE THE INSTRUMENT: the clean-fleet case comes first and must pass before any
  // FAIL this gate produces is worth acting on. A gate that has only ever fired is an
  // untested assertion — and the alarm it replaces could never fire at all.
  it("emits count=0 for a fleet where every site was measured", () => {
    // A verdict is what counts as measured (#1611): a green or failed suite carries one,
    // and a site with no suite is marked not applicable.
    const out = formatUnmeasuredSmokeSummary([
      {
        audit: "smoke",
        site: "caltex",
        summary: "smoke: suite green",
        details: { ok: "pass", checkedAt: "2026-10-21T06:43:00.000Z" },
      },
      {
        audit: "smoke",
        site: "sonder",
        summary: "smoke: suite failed (exit 1) — 1 failed",
        details: { ok: "fail", checkedAt: "2026-10-21T06:43:00.000Z" },
      },
      { audit: "smoke", site: "espada", summary: "no test:smoke script", notApplicable: true },
    ]);
    expect(out).toContain("FLEET_SMOKE_UNMEASURED count=0 sites=");
    expect(out).not.toContain("never measured");
  });

  it("names each unmeasured site and counts them", () => {
    const out = formatUnmeasuredSmokeSummary([
      {
        audit: "smoke",
        site: "caltex",
        summary: "smoke: suite green",
        details: { ok: "pass", checkedAt: "2026-10-21T06:43:00.000Z" },
      },
      { audit: "smoke", site: "reddoor", summary: `${SMOKE_UNMEASURED_PREFIX} — budget` },
      { audit: "smoke", site: "beachfront-dentistry", summary: `${SMOKE_UNMEASURED_PREFIX} — x` },
    ]);
    expect(out).toContain("FLEET_SMOKE_UNMEASURED count=2 sites=beachfront-dentistry,reddoor");
    expect(out).toContain("2 site(s) never measured: beachfront-dentistry; reddoor");
  });

  it("lists sites sorted, whatever order they finished in (#1677)", () => {
    // The pool returns results in completion order, which flips night to night.
    const unmeasured = (site: string) => ({
      audit: "smoke",
      site,
      summary: `${SMOKE_UNMEASURED_PREFIX} — x`,
    });
    const forward = formatUnmeasuredSmokeSummary([unmeasured("acme"), unmeasured("noinstall")]);
    const reverse = formatUnmeasuredSmokeSummary([unmeasured("noinstall"), unmeasured("acme")]);
    expect(reverse).toContain("FLEET_SMOKE_UNMEASURED count=2 sites=acme,noinstall");
    expect(reverse).toBe(forward);
  });

  it("a result whose details carry no checkedAt is not a verdict, as the write-back reads it", () => {
    const out = formatUnmeasuredSmokeSummary([
      { audit: "smoke", site: "caltex", summary: "smoke: odd", details: { ok: "pass" } },
    ]);
    expect(out).toContain("FLEET_SMOKE_UNMEASURED count=1 sites=caltex");
  });

  it("counts a skip whose pnpm was unavailable: the site has a suite and nothing ran", () => {
    const out = formatUnmeasuredSmokeSummary([
      { audit: "smoke", site: "espada", summary: "pnpm not available" },
    ]);
    expect(out).toContain("FLEET_SMOKE_UNMEASURED count=1 sites=espada");
  });

  it("ignores non-smoke audits sharing the pool", () => {
    const out = formatUnmeasuredSmokeSummary([
      { audit: "lighthouse", site: "caltex", summary: `${SMOKE_UNMEASURED_PREFIX} — decoy` },
    ]);
    expect(out).toContain("count=0");
  });
});

describe("audits/smoke — the site's CI builds before its suite, so the fleet does too (#1777)", () => {
  // The audit builds only under CI, as fleet-smoke runs (the spec's own condition).
  const priorCI = process.env.CI;
  beforeEach(() => {
    process.env.CI = "true";
  });
  afterEach(() => {
    if (priorCI === undefined) delete process.env.CI;
    else process.env.CI = priorCI;
  });

  /** A site whose package.json carries `build` beside `test:smoke`, as every
   *  SvelteKit site in the fleet does. Its smoke suite may hold specs that read
   *  the production build (`slice-simulator.spec`'s "the built client" block
   *  skips without one only when `CI` is unset, and Actions sets it). */
  async function siteWithBuild(): Promise<{ path: string; name: string }> {
    const dir = await mkdtemp(join(tmpdir(), "reddoor-smoke-build-"));
    await writeFile(
      join(dir, "package.json"),
      JSON.stringify({
        name: "acme",
        scripts: {
          build: "vite build",
          "test:smoke": "playwright install chromium && playwright test",
        },
      }),
      "utf-8",
    );
    await mkdir(join(dir, "node_modules"), { recursive: true });
    return { path: dir, name: "acme" };
  }

  it("runs `pnpm build` after sync and before the suite", async () => {
    const site = await siteWithBuild();
    const calls: Array<{ args: readonly string[]; timeoutMs: number | undefined }> = [];
    const spawn: SpawnFn = async (_c, a, opts) => {
      calls.push({ args: a, timeoutMs: opts?.timeoutMs });
      return { code: 0, stdout: "", stderr: "" };
    };
    const r = await smokeAudit({ site, spawn, now: NOW });
    expect(calls.map((c) => c.args)).toEqual([
      ["exec", "svelte-kit", "sync"],
      ["build"],
      ["test:smoke"],
    ]);
    expect(calls[1]?.timeoutMs).toBe(SMOKE_BUILD_TIMEOUT_MS);
    expect(r.status).toBe("pass");
  });

  describe("a gateServer: preview site, whose suite's own server builds (#1801)", () => {
    const priorGate = process.env.REDDOOR_GATE_SERVER;
    beforeEach(() => delete process.env.REDDOOR_GATE_SERVER);
    afterEach(() => {
      if (priorGate === undefined) delete process.env.REDDOOR_GATE_SERVER;
      else process.env.REDDOOR_GATE_SERVER = priorGate;
    });
    const SHARED =
      'import base from "@reddoorla/maintenance/configs/playwright-a11y";\nexport default base;\n';

    async function run(o: {
      gateServer?: string;
      config?: string;
      script?: string;
      suite?: { code: number; stdout: string; stderr: string };
    }) {
      const site = await siteWithBuild();
      const pkgPath = join(site.path, "package.json");
      const pkg = JSON.parse(await readFile(pkgPath, "utf-8"));
      if (o.script) pkg.scripts["test:smoke"] = o.script;
      if (o.gateServer) pkg.reddoor = { gateServer: o.gateServer };
      await writeFile(pkgPath, JSON.stringify(pkg), "utf-8");
      if (o.config) await writeFile(join(site.path, "playwright.config.ts"), o.config, "utf-8");
      const calls: string[] = [];
      const spawn: SpawnFn = async (_c, a) => {
        calls.push(a[0]!);
        return a[0] === "test:smoke" && o.suite ? o.suite : { code: 0, stdout: "", stderr: "" };
      };
      const result = await smokeAudit({ site, spawn, now: NOW });
      return { builds: calls.filter((c) => c === "build").length, calls, result };
    }

    it("does not build it a second time", async () => {
      const { builds, calls, result } = await run({ gateServer: "preview", config: SHARED });
      expect(builds).toBe(0);
      expect(calls).toContain("test:smoke");
      expect(result.status).toBe("pass");
    });

    it("follows the REDDOOR_GATE_SERVER override, both ways", async () => {
      process.env.REDDOOR_GATE_SERVER = "preview";
      expect((await run({ config: SHARED })).builds).toBe(0);
      process.env.REDDOOR_GATE_SERVER = "dev";
      expect((await run({ gateServer: "preview", config: SHARED })).builds).toBe(1);
    });

    // The smoke-suite template's config serves `vite dev` on REDDOOR_SMOKE_PORT whatever
    // the gate server is, so nothing but the audit builds the site.
    it("still builds when the config brings its own webServer", async () => {
      const own = `${SHARED}// webServer: { command: "npm run vite:dev" }\n`;
      expect((await run({ gateServer: "preview", config: own })).builds).toBe(1);
    });

    it("still builds when the config is missing or not the shared one", async () => {
      expect((await run({ gateServer: "preview" })).builds).toBe(1);
      expect((await run({ gateServer: "preview", config: "export default {};" })).builds).toBe(1);
    });

    // What Playwright 1.66.1 printed for each, its `[WebServer]` prefix on the server's stderr.
    const EXITED = "Error: Process from config.webServer was not able to start. Exit code: 1";
    it("a build that fails inside the server is NOT MEASURED, and names the error", async () => {
      const suite = {
        code: 1,
        stdout: `${EXITED}\n`,
        stderr: "[WebServer] error during build:\n[WebServer] Could not resolve ./gone.js\n",
      };
      const preview = await run({ gateServer: "preview", config: SHARED, suite });
      expect(preview.result.summary).toContain(SMOKE_UNMEASURED_PREFIX);
      expect(preview.result.summary).toContain("Could not resolve ./gone.js");
      expect(preview.result.details).toBeUndefined();
      // Where the audit made the build, the server's failure is the suite's, as before.
      const dev = await run({ config: SHARED, suite });
      expect(dev.result.details).toMatchObject({ ok: "fail" });
    });

    // The site built and cannot be served: its visitors would meet the same.
    it.each([
      ["crashes", EXITED],
      [
        "answers 500 until time runs out",
        "Error: Timed out waiting 300000ms from config.webServer.",
      ],
    ])("a preview that %s after a good build is a fail", async (_how, stdout) => {
      const suite = { code: 1, stdout, stderr: "[WebServer] Error: boom\n" };
      const { result } = await run({ gateServer: "preview", config: SHARED, suite });
      expect(result.details).toMatchObject({ ok: "fail" });
    });

    it("a test that failed after an error during build: line is a fail", async () => {
      const suite = {
        code: 1,
        stdout: "  1 failed\n",
        stderr: "[WebServer] error during build:\n",
      };
      const { result } = await run({ gateServer: "preview", config: SHARED, suite });
      expect(result.details).toMatchObject({ ok: "fail" });
    });

    it.each([
      "playwright test -c smoke.config.ts",
      "playwright test -csmoke.config.ts",
      "playwright test --config=smoke.config.ts",
    ])("still builds when the suite names a config of its own: %s", async (script) => {
      expect((await run({ gateServer: "preview", config: SHARED, script })).builds).toBe(1);
    });

    it("a failing test on such a site is still a fail", async () => {
      const suite = { code: 1, stdout: "  1 failed\n", stderr: "" };
      const { result } = await run({ gateServer: "preview", config: SHARED, suite });
      expect(result.details).toMatchObject({ ok: "fail" });
    });
  });

  it("does not build without CI, where the spec skips itself and a11y may be building", async () => {
    delete process.env.CI;
    const site = await siteWithBuild();
    const calls: Array<readonly string[]> = [];
    const spawn: SpawnFn = async (_c, a) => {
      calls.push(a);
      return { code: 0, stdout: "", stderr: "" };
    };
    const r = await smokeAudit({ site, spawn, now: NOW });
    expect(calls.some((a) => a[0] === "build")).toBe(false);
    expect(r.status).toBe("pass");
  });

  it("names vite's build error, not its warnings or its stack", async () => {
    const site = await siteWithBuild();
    // vite's shape: warnings, then the error, then its stack and fields.
    const stderr =
      "npm warn config x\n".repeat(30) +
      "error during build:\nRollupError: boom in +page.ts\n" +
      "    at getRollupError (file:///x/rollup/dist/es/shared/parseAst.js:1:1)\n".repeat(12) +
      "  code: 'PLUGIN_ERROR'\n}";
    const spawn: SpawnFn = async (_c, a) =>
      a[0] === "build" ? { code: 1, stdout: "", stderr } : { code: 0, stdout: "", stderr: "" };
    const r = await smokeAudit({ site, spawn, now: NOW });
    expect(r.summary).toContain("error during build: RollupError: boom in +page.ts");
  });

  it("a build that cannot spawn pnpm is a skip, not a crash", async () => {
    const site = await siteWithBuild();
    const spawn: SpawnFn = async (_c, a) => {
      if (a[0] === "build") throw Object.assign(new Error("spawn pnpm ENOENT"), { code: "ENOENT" });
      return { code: 0, stdout: "", stderr: "" };
    };
    const r = await smokeAudit({ site, spawn, now: NOW });
    expect(r).toMatchObject({ status: "skip", summary: "pnpm not available" });
  });

  it("does not build a site with no build script", async () => {
    const site = await siteWithSmokeScript();
    const calls: Array<readonly string[]> = [];
    const spawn: SpawnFn = async (_c, a) => {
      calls.push(a);
      return { code: 0, stdout: "", stderr: "" };
    };
    await smokeAudit({ site, spawn, now: NOW });
    expect(calls.some((a) => a[0] === "build")).toBe(false);
  });

  it("a build that fails is NOT MEASURED, never a smoke fail, and the suite never runs", async () => {
    const site = await siteWithBuild();
    let suiteRan = false;
    const spawn: SpawnFn = async (_c, a) => {
      if (a[0] === "build") return { code: 1, stdout: "", stderr: "Error: missing env PUBLIC_X" };
      if (a[0] === "test:smoke") suiteRan = true;
      return { code: 0, stdout: "", stderr: "" };
    };
    const r = await smokeAudit({ site, spawn, now: NOW });
    expect(suiteRan).toBe(false);
    expect(r.summary.startsWith(SMOKE_UNMEASURED_PREFIX)).toBe(true);
    expect(r.summary).toContain("pnpm build");
    expect(r.summary).toContain("missing env PUBLIC_X");
    expect(r.details).toBeUndefined();
    expect(isUnmeasuredSmoke(r)).toBe(true);
  });

  it("a build that times out is NOT MEASURED", async () => {
    const site = await siteWithBuild();
    const spawn: SpawnFn = async (_c, a) => {
      if (a[0] === "build") throw new SpawnTimeoutError("pnpm", SMOKE_BUILD_TIMEOUT_MS);
      return { code: 0, stdout: "", stderr: "" };
    };
    const r = await smokeAudit({ site, spawn, now: NOW });
    expect(r.summary.startsWith(SMOKE_UNMEASURED_PREFIX)).toBe(true);
    expect(r.details).toBeUndefined();
  });
});
