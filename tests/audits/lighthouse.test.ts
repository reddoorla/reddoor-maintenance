import { afterEach, describe, it, expect, vi } from "vitest";
import { readFile, mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lighthouseAudit, lhciInvocation } from "../../src/audits/lighthouse.js";
import { missingLighthouseCategories } from "../../src/audits/lighthouse-fields.js";
import type { SpawnFn, SpawnResult } from "../../src/audits/util/spawn.js";

async function tmpSite(): Promise<string> {
  return mkdtemp(join(tmpdir(), "reddoor-lh-"));
}

/**
 * Build a fake spawn that mimics real lhci by writing the .lighthouseci/
 * artifacts the audit reads. `manifest` and `assertionResults` are the parsed
 * forms; the spawn writes them as JSON files inside <cwd>/.lighthouseci/.
 */
/**
 * Mimics lhci 0.15+ output: writes one `lhr-<i>.json` per "run" (the audit
 * now scans the directory rather than reading manifest.json, which lhci no
 * longer writes). Each entry's `summary` becomes a `categories.X.score`
 * map in the lhr file.
 */
function lhciSpawn(
  manifest: Array<{ url: string; summary: Record<string, number>; htmlPath?: string }>,
  assertionResults?: Array<{
    name: string;
    actual: number;
    expected: number;
    operator: string;
    passed: boolean;
    level: "warn" | "error";
    auditProperty?: string;
    auditId?: string;
  }>,
  spawnExitCode = 0,
): SpawnFn {
  return async (_cmd, _args, opts) => {
    const cwd = opts?.cwd ?? process.cwd();
    const dir = join(cwd, ".lighthouseci");
    await mkdir(dir, { recursive: true });
    let i = 0;
    for (const entry of manifest) {
      const categories: Record<string, { score: number }> = {};
      for (const [k, v] of Object.entries(entry.summary)) {
        categories[k] = { score: v };
      }
      await writeFile(
        join(dir, `lhr-${Date.now()}-${i++}.json`),
        JSON.stringify({ requestedUrl: entry.url, finalUrl: entry.url, categories }),
        "utf-8",
      );
    }
    if (assertionResults) {
      await writeFile(
        join(dir, "assertion-results.json"),
        JSON.stringify(assertionResults),
        "utf-8",
      );
    }
    return { code: spawnExitCode, stdout: "", stderr: "" };
  };
}

describe("audits/lighthouse", () => {
  it("passes and surfaces real category scores when lhci writes a clean run", async () => {
    const cwd = await tmpSite();
    const result = await lighthouseAudit({
      site: { path: cwd },
      spawn: lhciSpawn(
        [
          {
            url: "http://localhost:5173/dev/a11y-fixtures",
            summary: {
              performance: 0.85,
              accessibility: 0.97,
              "best-practices": 0.95,
              seo: 0.95,
            },
          },
        ],
        [], // no assertion failures
      ),
    });
    expect(result.audit).toBe("lighthouse");
    expect(result.status).toBe("pass");
    const details = result.details as { summary: Record<string, number> };
    expect(details.summary.accessibility).toBe(0.97);
    expect(details.summary.performance).toBe(0.85);
  });

  it("warns when only warn-level assertions failed", async () => {
    const cwd = await tmpSite();
    const result = await lighthouseAudit({
      site: { path: cwd },
      spawn: lhciSpawn(
        [
          {
            url: "http://localhost:5173/dev/a11y-fixtures",
            summary: {
              performance: 0.5,
              accessibility: 0.97,
              "best-practices": 0.95,
              seo: 0.95,
            },
          },
        ],
        [
          {
            name: "categories:performance",
            actual: 0.5,
            expected: 0.7,
            operator: ">=",
            passed: false,
            level: "warn",
          },
        ],
        // lhci exits non-zero when any assertion fails, even warn-level
        1,
      ),
    });
    expect(result.status).toBe("warn");
  });

  it("fails when an error-level assertion is violated", async () => {
    const cwd = await tmpSite();
    const result = await lighthouseAudit({
      site: { path: cwd },
      spawn: lhciSpawn(
        [
          {
            url: "http://localhost:5173/dev/a11y-fixtures",
            summary: {
              performance: 0.85,
              accessibility: 0.3,
              "best-practices": 0.95,
              seo: 0.95,
            },
          },
        ],
        [
          {
            name: "categories:accessibility",
            actual: 0.3,
            expected: 0.95,
            operator: ">=",
            passed: false,
            level: "error",
          },
        ],
        1,
      ),
    });
    expect(result.status).toBe("fail");
    const details = result.details as {
      assertions: Array<{ level: string; category: string }>;
    };
    expect(details.assertions.some((a) => a.level === "error")).toBe(true);
  });

  it("does not crash on a malformed assertion whose `actual` is not a number", async () => {
    // External lhci JSON is untrusted: a missing/non-numeric `actual` must not
    // make `.toFixed` throw and take down the whole audit. Write the artifacts
    // directly so we can inject a malformed assertion shape the typed lhciSpawn
    // helper can't express.
    const cwd = await tmpSite();
    const malformedSpawn: SpawnFn = async (_cmd, _args, opts): Promise<SpawnResult> => {
      const dir = join(opts?.cwd ?? process.cwd(), ".lighthouseci");
      await mkdir(dir, { recursive: true });
      await writeFile(
        join(dir, `lhr-${Date.now()}-0.json`),
        JSON.stringify({
          requestedUrl: "http://localhost:5173/dev/a11y-fixtures",
          finalUrl: "http://localhost:5173/dev/a11y-fixtures",
          categories: { performance: { score: 0.5 } },
        }),
        "utf-8",
      );
      await writeFile(
        join(dir, "assertion-results.json"),
        JSON.stringify([
          {
            name: "categories:performance",
            // malformed: `actual` absent / non-numeric (null here)
            actual: null,
            expected: 0.7,
            operator: ">=",
            passed: false,
            level: "error",
          },
        ]),
        "utf-8",
      );
      return { code: 1, stdout: "", stderr: "" };
    };

    const result = await lighthouseAudit({ site: { path: cwd }, spawn: malformedSpawn });
    expect(result.status).toBe("fail");
    const details = result.details as {
      assertions: Array<{ level: string; category: string; message: string }>;
    };
    expect(details.assertions).toHaveLength(1);
    // The guard substitutes a readable fallback instead of throwing on .toFixed.
    expect(details.assertions[0]!.message).toContain("actual: n/a");
  });

  it("fails with no-output diagnostic when lhci exits non-zero without writing manifest", async () => {
    const cwd = await tmpSite();
    const result = await lighthouseAudit({
      site: { path: cwd },
      spawn: async () => ({ code: 1, stdout: "", stderr: "boom" }),
    });
    expect(result.status).toBe("fail");
    expect(result.summary).toMatch(/no manifest|boom/i);
  });

  it("skips with a clear message when lhci is missing", async () => {
    const cwd = await tmpSite();
    const result = await lighthouseAudit({
      site: { path: cwd },
      spawn: async () => {
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      },
    });
    expect(result.status).toBe("skip");
    expect(result.summary).toMatch(/lhci/i);
  });

  describe("per-site URL override", () => {
    /** A spawn that reads the `--config=<path>` lhci was given (the audit
     * deletes it after spawn returns, so we must read it now) and writes a
     * trivial passing manifest. */
    function capturingSpawn(): {
      spawn: SpawnFn;
      getConfigUrls: () => string[];
      getStartServerCommand: () => string;
    } {
      let capturedUrls: string[] | undefined;
      let capturedStartServerCommand: string | undefined;
      const spawn: SpawnFn = async (_cmd, args, opts): Promise<SpawnResult> => {
        const cfgArg = args.find((a) => a.startsWith("--config="));
        if (cfgArg) {
          const cfgPath = cfgArg.slice("--config=".length);
          const raw = await readFile(cfgPath, "utf-8");
          const cfg = JSON.parse(raw) as {
            ci: { collect: { url: string[]; startServerCommand: string } };
          };
          capturedUrls = cfg.ci.collect.url;
          capturedStartServerCommand = cfg.ci.collect.startServerCommand;
        }
        const cwd = opts?.cwd ?? process.cwd();
        const dir = join(cwd, ".lighthouseci");
        await mkdir(dir, { recursive: true });
        // lhci 0.15+ writes lhr-*.json (not manifest.json) — the audit
        // scans for these.
        await writeFile(
          join(dir, "lhr-1.json"),
          JSON.stringify({
            requestedUrl: "x",
            categories: { performance: { score: 1 }, accessibility: { score: 1 } },
          }),
          "utf-8",
        );
        await writeFile(join(dir, "assertion-results.json"), "[]", "utf-8");
        return { code: 0, stdout: "", stderr: "" };
      };
      const getConfigUrls = () => {
        if (!capturedUrls) throw new Error("spawn was never called");
        return capturedUrls;
      };
      const getStartServerCommand = () => {
        if (!capturedStartServerCommand) throw new Error("spawn was never called");
        return capturedStartServerCommand;
      };
      return { spawn, getConfigUrls, getStartServerCommand };
    }

    /**
     * The audit allocates a dynamic free port (caltex 2026-05-28 zombie-vite
     * incident). Assertions check `localhost` + path + valid port shape
     * rather than a literal 5173 string.
     */
    function expectLocalhostUrl(actual: string, expectedPath: string): number {
      const u = new URL(actual);
      expect(u.hostname).toBe("localhost");
      expect(u.pathname).toBe(expectedPath);
      const port = Number(u.port);
      expect(port).toBeGreaterThan(1024);
      expect(port).toBeLessThan(65_536);
      return port;
    }

    it("uses package.json#reddoor.lighthouseUrl when present (path preserved, port rewritten)", async () => {
      const cwd = await tmpSite();
      await writeFile(
        join(cwd, "package.json"),
        JSON.stringify({
          name: "caltex-landing",
          reddoor: { lighthouseUrl: "http://localhost:5173/" },
        }),
      );
      const { spawn, getConfigUrls } = capturingSpawn();
      const result = await lighthouseAudit({ site: { path: cwd }, spawn });
      expect(result.status).toBe("pass");
      const urls = getConfigUrls();
      expect(urls).toHaveLength(1);
      const port = expectLocalhostUrl(urls[0]!, "/");
      // The default 5173 must NOT be passed to lhci — that's the zombie-vite
      // failure mode this fix exists to prevent.
      expect(port).not.toBe(5173);
    });

    it("falls back to the default URL when package.json has no reddoor key", async () => {
      const cwd = await tmpSite();
      await writeFile(join(cwd, "package.json"), JSON.stringify({ name: "untouched" }));
      const { spawn, getConfigUrls } = capturingSpawn();
      await lighthouseAudit({ site: { path: cwd }, spawn });
      const urls = getConfigUrls();
      expect(urls).toHaveLength(1);
      expectLocalhostUrl(urls[0]!, "/dev/a11y-fixtures");
    });

    it("falls back to the default URL when no package.json exists at all", async () => {
      const cwd = await tmpSite();
      const { spawn, getConfigUrls } = capturingSpawn();
      await lighthouseAudit({ site: { path: cwd }, spawn });
      const urls = getConfigUrls();
      expect(urls).toHaveLength(1);
      expectLocalhostUrl(urls[0]!, "/dev/a11y-fixtures");
    });
  });

  // #2312: vite 8.4 refuses a second `vite dev` for the same project, so the
  // checkout-mode server died beside the a11y audit's or the smoke gate's in
  // an all-audits run. vite 8.3 rejects the flag, so it follows the version.
  describe("vite 8.4 command lock (#2312)", () => {
    async function startCommandFor(version: string): Promise<string> {
      const cwd = await tmpSite();
      await mkdir(join(cwd, "node_modules", "vite"), { recursive: true });
      await writeFile(
        join(cwd, "node_modules", "vite", "package.json"),
        JSON.stringify({ name: "vite", version }),
      );
      let captured: string | undefined;
      const spawn: SpawnFn = async (_cmd, args, opts): Promise<SpawnResult> => {
        const cfgArg = args.find((a) => a.startsWith("--config="));
        if (cfgArg) {
          const cfg = JSON.parse(await readFile(cfgArg.slice("--config=".length), "utf-8")) as {
            ci: { collect: { startServerCommand: string } };
          };
          captured = cfg.ci.collect.startServerCommand;
        }
        const dir = opts?.cwd ?? process.cwd();
        await mkdir(join(dir, ".lighthouseci"), { recursive: true });
        await writeFile(
          join(dir, ".lighthouseci", "lhr-1.json"),
          JSON.stringify({ requestedUrl: "x", categories: { performance: { score: 1 } } }),
          "utf-8",
        );
        await writeFile(join(dir, ".lighthouseci", "assertion-results.json"), "[]", "utf-8");
        return { code: 0, stdout: "", stderr: "" };
      };
      await lighthouseAudit({ site: { path: cwd }, spawn });
      expect(captured).toBeDefined();
      return captured!;
    }

    it("passes --bypass-lock when the site's vite is 8.4", async () => {
      expect(await startCommandFor("8.4.0")).toMatch(/--strictPort --bypass-lock$/);
    });

    it("never passes --bypass-lock to vite 8.3, which rejects it", async () => {
      expect(await startCommandFor("8.3.8")).not.toContain("--bypass-lock");
    });
  });

  // Regression for the caltex 2026-05-28 incident: zombie vite processes on
  // 5173 caused the audit to silently probe a stale server. Hardening pins
  // the dev server to a freshly-allocated port and forces `--strictPort` so
  // vite fails loudly if anything else is squatting on it.
  describe("port hardening (caltex zombie-vite regression)", () => {
    it("startServerCommand passes the allocated port + --strictPort to vite, matching the URL port", async () => {
      const cwd = await tmpSite();
      let capturedStartCommand: string | undefined;
      let capturedUrls: string[] | undefined;
      const spawn: SpawnFn = async (_cmd, args, opts): Promise<SpawnResult> => {
        const cfgArg = args.find((a) => a.startsWith("--config="));
        if (cfgArg) {
          const cfgPath = cfgArg.slice("--config=".length);
          const raw = await readFile(cfgPath, "utf-8");
          const cfg = JSON.parse(raw) as {
            ci: { collect: { url: string[]; startServerCommand: string } };
          };
          capturedStartCommand = cfg.ci.collect.startServerCommand;
          capturedUrls = cfg.ci.collect.url;
        }
        const cwd2 = opts?.cwd ?? process.cwd();
        await mkdir(join(cwd2, ".lighthouseci"), { recursive: true });
        await writeFile(
          join(cwd2, ".lighthouseci", "lhr-1.json"),
          JSON.stringify({ requestedUrl: "x", categories: { performance: { score: 1 } } }),
          "utf-8",
        );
        await writeFile(join(cwd2, ".lighthouseci", "assertion-results.json"), "[]", "utf-8");
        return { code: 0, stdout: "", stderr: "" };
      };
      await lighthouseAudit({ site: { path: cwd }, spawn });
      expect(capturedStartCommand).toBeDefined();
      expect(capturedUrls).toBeDefined();
      // The vite spawn args have to include --strictPort so vite refuses to
      // bump on collision — without it, a zombie steals the audit.
      expect(capturedStartCommand!).toMatch(/--strictPort\b/);
      const portMatch = capturedStartCommand!.match(/--port\s+(\d+)/);
      expect(portMatch).not.toBeNull();
      const startPort = Number(portMatch![1]);
      // And the URL lhci probes must point at the SAME port — otherwise
      // we'd start vite on N and audit something else.
      const urlPort = Number(new URL(capturedUrls![0]!).port);
      expect(urlPort).toBe(startPort);
    });
  });

  describe("deployed-URL mode (no dev server)", () => {
    /** A spawn that captures the lhci `ci` config block and the cwd it ran in,
     * then writes a 3-run passing result so the audit's parser succeeds. */
    function captureCiSpawn(): {
      spawn: SpawnFn;
      getCi: () => {
        collect: {
          url: string[];
          numberOfRuns: number;
          startServerCommand?: string;
          settings: { preset: string };
        };
        upload: { target: string };
      };
      getCwd: () => string | undefined;
    } {
      let ci: ReturnType<ReturnType<typeof captureCiSpawn>["getCi"]> | undefined;
      let cwdUsed: string | undefined;
      const spawn: SpawnFn = async (_cmd, args, opts): Promise<SpawnResult> => {
        const cfgArg = args.find((a) => a.startsWith("--config="));
        if (cfgArg) {
          const raw = await readFile(cfgArg.slice("--config=".length), "utf-8");
          ci = (JSON.parse(raw) as { ci: typeof ci }).ci;
        }
        cwdUsed = opts?.cwd;
        const dir = join(opts?.cwd ?? process.cwd(), ".lighthouseci");
        await mkdir(dir, { recursive: true });
        for (let i = 0; i < 3; i++) {
          await writeFile(
            join(dir, `lhr-${i}.json`),
            JSON.stringify({
              requestedUrl: "https://www.caltexmedical.com/",
              categories: {
                performance: { score: 0.92 },
                accessibility: { score: 1 },
                "best-practices": { score: 0.78 },
                seo: { score: 0.92 },
              },
            }),
            "utf-8",
          );
        }
        await writeFile(join(dir, "assertion-results.json"), "[]", "utf-8");
        return { code: 0, stdout: "", stderr: "" };
      };
      return {
        spawn,
        getCi: () => {
          if (!ci) throw new Error("spawn was never called with a --config");
          return ci;
        },
        getCwd: () => cwdUsed,
      };
    }

    it("audits the deployed URL directly with no startServerCommand", async () => {
      const { spawn, getCi } = captureCiSpawn();
      const result = await lighthouseAudit({
        site: { path: "/does/not/exist", deployedUrl: "https://www.caltexmedical.com/" },
        spawn,
      });
      expect(result.status).toBe("pass");
      const ci = getCi();
      expect(ci.collect.url).toEqual(["https://www.caltexmedical.com/"]);
      expect(ci.collect.startServerCommand).toBeUndefined();
      expect(ci.collect.numberOfRuns).toBe(3);
      expect(ci.collect.settings.preset).toBe("desktop");
      const details = result.details as { summary: Record<string, number> };
      expect(details.summary["best-practices"]).toBeCloseTo(0.78);
    });

    it("never uses site.path as the lhci cwd (no checkout required)", async () => {
      const { spawn, getCwd } = captureCiSpawn();
      await lighthouseAudit({
        site: { path: "/does/not/exist/checkout", deployedUrl: "https://x.example/" },
        spawn,
      });
      expect(getCwd()).toBeDefined();
      expect(getCwd()).not.toBe("/does/not/exist/checkout");
    });

    it("uploads to the filesystem, never public storage (no 200 public uploads at fleet scale)", async () => {
      const { spawn, getCi } = captureCiSpawn();
      await lighthouseAudit({ site: { path: "/x", deployedUrl: "https://x.example/" }, spawn });
      expect(getCi().upload.target).toBe("filesystem");
    });

    // Regression for the erp-industrials reproducible nightly flake
    // (morning-brief 2026-06-10 MEDIUM-F): 3 serial cold lhci runs
    // (~45-60s each + first-use Chrome download) can exceed a 3-min wall
    // clock → SIGTERM → no lhr-*.json → "no scores". The deployed path must
    // get the SAME 5-min budget the checkout path already has.
    it("gives the deployed audit the same 5-minute budget as the checkout path", async () => {
      let capturedTimeoutMs: number | undefined;
      const spawn: SpawnFn = async (_cmd, _args, opts): Promise<SpawnResult> => {
        capturedTimeoutMs = opts?.timeoutMs;
        const dir = join(opts?.cwd ?? process.cwd(), ".lighthouseci");
        await mkdir(dir, { recursive: true });
        await writeFile(
          join(dir, "lhr-0.json"),
          JSON.stringify({
            requestedUrl: "https://x.example/",
            categories: { performance: { score: 1 } },
          }),
          "utf-8",
        );
        await writeFile(join(dir, "assertion-results.json"), "[]", "utf-8");
        return { code: 0, stdout: "", stderr: "" };
      };
      await lighthouseAudit({ site: { path: "/x", deployedUrl: "https://x.example/" }, spawn });
      expect(capturedTimeoutMs).toBe(5 * 60_000);
    });
  });

  // Regression for the caltex 2026-05-28 (0.10.5) dogfood failure: lhci
  // 0.15+ no longer writes `manifest.json`. The audit used to read it
  // directly and report "no manifest written" against perfectly healthy
  // runs. It now scans for `lhr-*.json` files and builds the equivalent.
  describe("lhci 0.15+ output (no manifest.json)", () => {
    it("reads scores from lhr-*.json when manifest.json is absent", async () => {
      const cwd = await tmpSite();
      const spawn: SpawnFn = async (_cmd, _args, opts): Promise<SpawnResult> => {
        const dir = join(opts?.cwd ?? cwd, ".lighthouseci");
        await mkdir(dir, { recursive: true });
        // Two runs, no manifest.json — matches what real lhci 0.15.1 writes.
        await writeFile(
          join(dir, "lhr-1.json"),
          JSON.stringify({
            requestedUrl: "http://localhost:5173/dev/a11y-fixtures",
            categories: {
              performance: { score: 0.8 },
              accessibility: { score: 0.95 },
              "best-practices": { score: 0.9 },
              seo: { score: 1 },
            },
          }),
          "utf-8",
        );
        await writeFile(
          join(dir, "lhr-2.json"),
          JSON.stringify({
            requestedUrl: "http://localhost:5173/dev/a11y-fixtures",
            categories: {
              performance: { score: 0.9 },
              accessibility: { score: 0.97 },
              "best-practices": { score: 0.92 },
              seo: { score: 1 },
            },
          }),
          "utf-8",
        );
        await writeFile(join(dir, "assertion-results.json"), "[]", "utf-8");
        return { code: 0, stdout: "", stderr: "" };
      };
      const result = await lighthouseAudit({ site: { path: cwd }, spawn });
      expect(result.status).toBe("pass");
      const details = result.details as { summary: Record<string, number> };
      // Averaged across two lhr files.
      expect(details.summary.performance).toBeCloseTo(0.85);
      expect(details.summary.accessibility).toBeCloseTo(0.96);
    });

    it("reports a clear failure when neither manifest nor lhr-*.json was written", async () => {
      const cwd = await tmpSite();
      const spawn: SpawnFn = async (_cmd, _args, opts): Promise<SpawnResult> => {
        // Empty .lighthouseci/ — simulates lhci failing before writing
        // any artifacts.
        await mkdir(join(opts?.cwd ?? cwd, ".lighthouseci"), { recursive: true });
        return { code: 1, stdout: "", stderr: "vite spawn failed" };
      };
      const result = await lighthouseAudit({ site: { path: cwd }, spawn });
      expect(result.status).toBe("fail");
      // Error message must reflect the actual filename we look for now,
      // not the stale "no manifest written" string.
      expect(result.summary).toMatch(/lhr-\*\.json/);
      expect(result.summary).toMatch(/vite spawn failed/);
    });

    it("ignores non-lhr files in .lighthouseci/ (links.json, html reports, etc.)", async () => {
      const cwd = await tmpSite();
      const spawn: SpawnFn = async (_cmd, _args, opts): Promise<SpawnResult> => {
        const dir = join(opts?.cwd ?? cwd, ".lighthouseci");
        await mkdir(dir, { recursive: true });
        await writeFile(
          join(dir, "lhr-1.json"),
          JSON.stringify({
            requestedUrl: "http://localhost:5173/x",
            categories: { accessibility: { score: 1 } },
          }),
          "utf-8",
        );
        // These are real artifacts lhci writes alongside lhr-*.json; the
        // scanner must not try to JSON-parse the HTML or pick links.json
        // up as a phantom run entry.
        await writeFile(join(dir, "lhr-1.html"), "<html>not json</html>", "utf-8");
        await writeFile(join(dir, "links.json"), JSON.stringify({ x: "y" }), "utf-8");
        await writeFile(join(dir, "assertion-results.json"), "[]", "utf-8");
        return { code: 0, stdout: "", stderr: "" };
      };
      const result = await lighthouseAudit({ site: { path: cwd }, spawn });
      expect(result.status).toBe("pass");
      const details = result.details as { summary: Record<string, number> };
      expect(details.summary.accessibility).toBe(1);
    });
  });

  describe("Chrome's sandbox under root (#1132)", () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    function chromeFlagsSpawn(): { spawn: SpawnFn; flags: () => unknown } {
      let chromeFlags: unknown = "never-called";
      const spawn: SpawnFn = async (_cmd, args, opts): Promise<SpawnResult> => {
        const cfgArg = args.find((a) => a.startsWith("--config="));
        if (cfgArg) {
          const raw = await readFile(cfgArg.slice("--config=".length), "utf-8");
          const ci = (
            JSON.parse(raw) as { ci: { collect: { settings?: { chromeFlags?: unknown } } } }
          ).ci;
          chromeFlags = ci.collect.settings?.chromeFlags;
        }
        const dir = join(opts?.cwd ?? process.cwd(), ".lighthouseci");
        await mkdir(dir, { recursive: true });
        await writeFile(
          join(dir, "lhr-0.json"),
          JSON.stringify({ requestedUrl: "https://x.example/", categories: { seo: { score: 1 } } }),
          "utf-8",
        );
        return { code: 0, stdout: "", stderr: "" };
      };
      return { spawn, flags: () => chromeFlags };
    }

    const modes = [
      ["deployed", { deployedUrl: "https://x.example/" }],
      ["checkout", {}],
    ] as const;

    for (const [mode, extra] of modes) {
      it(`${mode}: passes --no-sandbox to Chrome when running as root`, async () => {
        vi.spyOn(process, "getuid").mockReturnValue(0);
        const { spawn, flags } = chromeFlagsSpawn();
        const result = await lighthouseAudit({ site: { path: await tmpSite(), ...extra }, spawn });
        expect(result.status).toBe("pass");
        expect(flags()).toBe("--no-sandbox");
      });

      it(`${mode}: keeps Chrome's sandbox when not running as root`, async () => {
        vi.spyOn(process, "getuid").mockReturnValue(1001);
        const { spawn, flags } = chromeFlagsSpawn();
        const result = await lighthouseAudit({ site: { path: await tmpSite(), ...extra }, spawn });
        expect(result.status).toBe("pass");
        expect(flags()).toBeUndefined();
      });
    }

    it("keeps the checkout config's own settings when adding the flag", async () => {
      vi.spyOn(process, "getuid").mockReturnValue(0);
      let settings: Record<string, unknown> | undefined;
      const spawn: SpawnFn = async (_cmd, args) => {
        const cfgArg = args.find((a) => a.startsWith("--config="))!;
        const raw = await readFile(cfgArg.slice("--config=".length), "utf-8");
        settings = (JSON.parse(raw) as { ci: { collect: { settings: Record<string, unknown> } } })
          .ci.collect.settings;
        return { code: 1, stdout: "", stderr: "" };
      };
      await lighthouseAudit({ site: { path: await tmpSite() }, spawn });
      expect(settings).toMatchObject({ preset: "desktop", skipAudits: ["uses-http2"] });
    });
  });

  describe("the failure summary names lhci's own error (#1132)", () => {
    const npmNoise = [
      "npm warn deprecated glob@7.2.3: Old versions of glob are not supported, and contain widely publicized security vulnerabilities, which have been fixed in the current version. Please update. Support for old versions may be removed.",
      "npm warn deprecated inflight@1.0.6: This module is not supported, and leaks memory.",
    ].join("\n");

    async function summaryFor(stderr: string): Promise<string> {
      const result = await lighthouseAudit({
        site: { path: await tmpSite(), deployedUrl: "https://x.example/" },
        spawn: async () => ({
          code: 1,
          stdout: "Running Lighthouse 3 time(s) on https://x.example/\nRun #1...failed!\n",
          stderr,
        }),
      });
      expect(result.status).toBe("fail");
      return result.summary;
    }

    it("names the missing Chrome, not npm's deprecation warnings", async () => {
      const summary = await summaryFor(
        [
          npmNoise,
          "Error: Lighthouse failed with exit code 1",
          "    at ChildProcess.<anonymous> (/root/.npm/_npx/x/node_modules/@lhci/cli/src/collect/node-runner.js:120:21)",
          "Runtime error encountered: The CHROME_PATH environment variable must be set to a Chrome/Chromium executable no older than Chrome stable.",
          "Error",
          "    at new LauncherError (file:///root/.npm/_npx/x/chrome-launcher/dist/utils.js:28:22)",
        ].join("\n"),
      );
      expect(summary).toContain(
        "The CHROME_PATH environment variable must be set to a Chrome/Chromium executable",
      );
      expect(summary).not.toMatch(/npm warn/i);
    });

    it("names Chrome's refusal to run as root over lhci's generic launch error", async () => {
      const summary = await summaryFor(
        [
          npmNoise,
          "2026-10-04T20:12:08.765Z LH:ChromeLauncher Waiting for browser.....",
          "2026-10-04T20:12:08.765Z LH:ChromeLauncher:error waiting for dynamic debugging port in chrome-err.log",
          "2026-10-04T20:12:08.765Z LH:ChromeLauncher:error [3303:3303:1004/201143.740504:ERROR:content/browser/zygote_host/zygote_host_impl_linux.cc:101] Running as root without --no-sandbox is not supported. See https://crbug.com/638180.",
          "",
          "Runtime error encountered: waiting for dynamic debugging port in chrome-err.log",
          "Error: waiting for dynamic debugging port in chrome-err.log",
        ].join("\n"),
      );
      expect(summary).toContain("Running as root without --no-sandbox is not supported");
      expect(summary).not.toMatch(/npm warn/i);
    });

    it("names autorun's failed healthcheck, which lhci prints on stdout", async () => {
      const result = await lighthouseAudit({
        site: { path: await tmpSite(), deployedUrl: "https://x.example/" },
        spawn: async () => ({
          code: 1,
          stdout: [
            "✅  .lighthouseci/ directory writable",
            "✅  Configuration file found",
            "❌  Chrome installation not found",
            "❌  Ancestor hash not determinable",
            "Healthcheck failed!",
            "",
          ].join("\n"),
          stderr: npmNoise,
        }),
      });
      expect(result.summary).toContain(
        "Chrome installation not found / Ancestor hash not determinable",
      );
      expect(result.summary).not.toMatch(/npm warn/i);
    });

    it("falls back to stderr without npm's warnings when lhci names no error", async () => {
      const summary = await summaryFor(`${npmNoise}\nsomething else broke`);
      expect(summary).toContain("something else broke");
      expect(summary).not.toMatch(/npm warn/i);
    });
  });

  // #1662: a category is averaged only when more than half the runs carry it.
  // The other three categories sit on every run, so the result stays scored and
  // only performance is in question.
  describe("a category must be on more than half the runs (#1662)", () => {
    const rest = { accessibility: 1, "best-practices": 1, seo: 1 };
    const run = (performance: number | null) => ({
      url: "http://localhost:5173/dev/a11y-fixtures",
      summary: performance === null ? rest : { ...rest, performance },
    });

    it("leaves a category that one run of three carries out of the summary", async () => {
      const result = await lighthouseAudit({
        site: { path: await tmpSite() },
        spawn: lhciSpawn([run(null), run(null), run(0.42)]),
      });
      const details = result.details as { summary: Record<string, number> };
      expect(details.summary).not.toHaveProperty("performance");
      expect(details.summary.accessibility).toBe(1);
      expect(result.status).toBe("warn");
      expect(result.summary).toBe(
        "lighthouse: performance not measured on half or more of the runs",
      );
      expect(missingLighthouseCategories(result)).toEqual(["performance"]);
    });

    it("averages a category that two runs of three carry", async () => {
      const result = await lighthouseAudit({
        site: { path: await tmpSite() },
        spawn: lhciSpawn([run(null), run(0.4), run(0.6)]),
      });
      const details = result.details as { summary: Record<string, number> };
      expect(details.summary.performance).toBeCloseTo(0.5);
      expect(missingLighthouseCategories(result)).toEqual([]);
    });

    it("leaves a category that one run of two carries out: half is not more than half", async () => {
      const result = await lighthouseAudit({
        site: { path: await tmpSite() },
        spawn: lhciSpawn([run(0.4), run(null)]),
      });
      const details = result.details as { summary: Record<string, number> };
      expect(details.summary).not.toHaveProperty("performance");
      expect(missingLighthouseCategories(result)).toEqual(["performance"]);
    });
  });

  // #1924: checkedAt is the time lhci started, so it is never later than the
  // moment the spawn was called. The fake spawn waits, so a stamp taken after
  // the spawn returns lands after the recorded time and fails.
  describe("checkedAt is taken before lhci starts (#1924)", () => {
    function timedSpawn(started: number[]): SpawnFn {
      return async (_cmd, _args, opts): Promise<SpawnResult> => {
        started.push(Date.now());
        await new Promise((resolve) => setTimeout(resolve, 20));
        const dir = join(opts?.cwd ?? process.cwd(), ".lighthouseci");
        await mkdir(dir, { recursive: true });
        await writeFile(
          join(dir, "lhr-0.json"),
          JSON.stringify({
            requestedUrl: "https://x.example/",
            categories: { performance: { score: 0.9 } },
          }),
          "utf-8",
        );
        await writeFile(join(dir, "assertion-results.json"), "[]", "utf-8");
        return { code: 0, stdout: "", stderr: "" };
      };
    }

    function expectStampedBeforeStart(checkedAt: unknown, started: number[]): void {
      expect(typeof checkedAt).toBe("string");
      expect(new Date(checkedAt as string).toISOString()).toBe(checkedAt);
      expect(Date.parse(checkedAt as string)).toBeLessThanOrEqual(started[0]!);
    }

    it("deployed: stamps checkedAt no later than the lhci spawn", async () => {
      const started: number[] = [];
      const result = await lighthouseAudit({
        site: { path: "/x", deployedUrl: "https://x.example/" },
        spawn: timedSpawn(started),
      });
      expect(started).toHaveLength(1);
      expectStampedBeforeStart((result.details as { checkedAt: unknown }).checkedAt, started);
    });

    it("checkout: stamps checkedAt no later than the lhci spawn", async () => {
      const started: number[] = [];
      const result = await lighthouseAudit({
        site: { path: await tmpSite() },
        spawn: timedSpawn(started),
      });
      expect(started).toHaveLength(1);
      expectStampedBeforeStart((result.details as { checkedAt: unknown }).checkedAt, started);
    });
  });

  // #2282: both paths must run exactly what lhciInvocation names for the config
  // they wrote. REDDOOR_LHCI_BIN is stubbed empty so the resolved lhci is the one
  // under test, whatever the shell that runs the suite has set.
  describe("both paths spawn what lhciInvocation names (#2282)", () => {
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    function recordingSpawn(seen: Array<{ cmd: string; args: string[] }>): SpawnFn {
      return async (cmd, args, opts): Promise<SpawnResult> => {
        seen.push({ cmd, args: [...args] });
        const dir = join(opts?.cwd ?? process.cwd(), ".lighthouseci");
        await mkdir(dir, { recursive: true });
        await writeFile(
          join(dir, "lhr-0.json"),
          JSON.stringify({
            requestedUrl: "https://x.example/",
            categories: { performance: { score: 0.9 } },
          }),
          "utf-8",
        );
        await writeFile(join(dir, "assertion-results.json"), "[]", "utf-8");
        return { code: 0, stdout: "", stderr: "" };
      };
    }

    const modes = [
      ["deployed", { deployedUrl: "https://x.example/" }],
      ["checkout", {}],
    ] as const;

    for (const [mode, extra] of modes) {
      it(`${mode}: spawns the cmd and args lhciInvocation(configPath) returns`, async () => {
        vi.stubEnv("REDDOOR_LHCI_BIN", "");
        const seen: Array<{ cmd: string; args: string[] }> = [];
        await lighthouseAudit({
          site: { path: await tmpSite(), ...extra },
          spawn: recordingSpawn(seen),
        });
        expect(seen).toHaveLength(1);
        const call = seen[0]!;
        const configArg = call.args.find((a) => a.startsWith("--config="));
        expect(configArg).toBeDefined();
        const expected = lhciInvocation(configArg!.slice("--config=".length));
        expect(call.cmd).toBe(expected.cmd);
        expect(call.args).toEqual(expected.args);
      });
    }
  });
});
