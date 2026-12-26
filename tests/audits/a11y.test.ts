import { describe, it, expect } from "vitest";
import { mkdtemp, mkdir, writeFile, readFile, chmod } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  a11yAudit,
  GATE_FIXTURES_ENV,
  PREVIEW_PROBE_ROUTE,
  classifyRouteResponse,
  describeFrameNodesDropped,
  describeHydration,
  describeReveals,
  describeSkipped,
  describeThirdPartyErrors,
  describeViolations,
  type RevealRecord,
} from "../../src/audits/a11y.js";
import { revealBelowFold } from "../../src/audits/util/reveal-below-fold.js";
import {
  collectFrameErrorLogs,
  firstStackUrl,
  frameOnPathIsForeign,
  isForeignUrl,
  recordFrameErrors,
  resolveTargetElement,
  splitCrossOriginFrameNodes,
  splitThirdPartyErrors,
} from "../../src/audits/util/cross-origin.js";
import {
  contrastUnmeasuredHelp,
  ruleErroredHelp,
  unparseableColourRemedy,
  unparseableContrastNodes,
} from "../../src/audits/util/contrast-unmeasured.js";
import { deflateSync, inflateSync } from "node:zlib";
import {
  contrastEqualHelp,
  equalContrastNodes,
  EQUAL_CHECK_BUDGET_MS,
  EQUAL_PIXEL_TOLERANCE,
  describeEqualUnchecked,
  samePixels,
  screenEqualNode,
  type SavedPaint,
} from "../../src/audits/util/contrast-equal.js";
import { readAxeResults } from "../../src/audits/util/axe-results.js";
import {
  canExcludeBlendNode,
  describeBlendUnmeasured,
  isExcludableBlendCrash,
  reincludedChildren,
  sameBlendTargets,
  unsupportedBlendModeAt,
} from "../../src/audits/util/blend-mode.js";
import type { SpawnFn } from "../../src/audits/util/spawn.js";

async function tmpSite(): Promise<string> {
  return mkdtemp(join(tmpdir(), "reddoor-a11y-test-"));
}

type A11yArtifact = {
  totalViolations: number;
  byImpact: Partial<Record<"minor" | "moderate" | "serious" | "critical", number>>;
  violations?: Array<{ id: string; impact: string; route: string; help?: string }>;
  skipped?: Array<{ route: string; path: string; status: number | null; reason: string }>;
  measured?: Array<{ route: string; ruleNodes: Record<string, number> }>;
  reveals?: RevealRecord[];
  frameNodesDropped?: Array<{ route: string; count: number; rules: string[] }>;
  thirdPartyErrors?: Array<{
    route: string;
    frame?: string;
    source: string | null;
    message: string;
  }>;
  blendUnmeasured?: Array<{
    route: string;
    rule: string;
    blendMode: string | null;
    target: unknown;
  }>;
  equalRatioVisible?: Array<{ route: string; target: unknown; reason: string }>;
};

/**
 * Build a fake spawn that mimics the Playwright spec the audit writes:
 * it writes the JSON artifact to <cwd>/.reddoor-a11y/results.json and exits.
 */
function playwrightSpawn(artifact: A11yArtifact, spawnExitCode = 0): SpawnFn {
  return async (_cmd, _args, opts) => {
    const cwd = opts?.cwd ?? process.cwd();
    const dir = join(cwd, ".reddoor-a11y");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "results.json"), JSON.stringify(artifact), "utf-8");
    return { code: spawnExitCode, stdout: "", stderr: "" };
  };
}

describe("audits/a11y", () => {
  it("passes when no violations are written", async () => {
    const cwd = await tmpSite();
    const result = await a11yAudit({
      site: { path: cwd },
      spawn: playwrightSpawn({ totalViolations: 0, byImpact: {} }, 0),
    });
    expect(result.audit).toBe("a11y");
    expect(result.status).toBe("pass");
  });

  it("warns for minor/moderate-only violations", async () => {
    const cwd = await tmpSite();
    const result = await a11yAudit({
      site: { path: cwd },
      spawn: playwrightSpawn(
        {
          totalViolations: 3,
          byImpact: { minor: 1, moderate: 2 },
          violations: [
            { id: "color-contrast", impact: "moderate", route: "fixtures" },
            { id: "color-contrast", impact: "moderate", route: "fixtures" },
            { id: "label", impact: "minor", route: "animate-in" },
          ],
        },
        // Playwright exits non-zero when the test fails, but the audit
        // should classify by impact, not by exit code alone.
        1,
      ),
    });
    expect(result.status).toBe("warn");
    const details = result.details as A11yArtifact;
    expect(details.totalViolations).toBe(3);
    expect(details.byImpact.moderate).toBe(2);
  });

  it("fails when any serious or critical violation exists", async () => {
    const cwd = await tmpSite();
    const result = await a11yAudit({
      site: { path: cwd },
      spawn: playwrightSpawn(
        {
          totalViolations: 1,
          byImpact: { critical: 1 },
          violations: [{ id: "aria-required-attr", impact: "critical", route: "fixtures" }],
        },
        1,
      ),
    });
    expect(result.status).toBe("fail");
  });

  it("surfaces individual violation entries in details for fleet reports", async () => {
    const cwd = await tmpSite();
    const result = await a11yAudit({
      site: { path: cwd },
      spawn: playwrightSpawn(
        {
          totalViolations: 1,
          byImpact: { critical: 1 },
          violations: [{ id: "aria-required-attr", impact: "critical", route: "fixtures" }],
        },
        1,
      ),
    });
    const details = result.details as A11yArtifact;
    expect(details.violations).toHaveLength(1);
    expect(details.violations?.[0]?.id).toBe("aria-required-attr");
  });

  it("fails with a clear diagnostic when playwright exits non-zero without writing results", async () => {
    const cwd = await tmpSite();
    const result = await a11yAudit({
      site: { path: cwd },
      spawn: async () => ({ code: 1, stdout: "", stderr: "spec failed to compile" }),
    });
    expect(result.status).toBe("fail");
    expect(result.summary).toBe("a11y: no results written (exit 1) — spec failed to compile");
  });

  // Verbatim from a run with an empty PLAYWRIGHT_BROWSERS_PATH (#905): the
  // line reporter prints the test's error to stdout, and stderr holds only
  // what the web server said.
  const NPM_WARN =
    '[WebServer] npm warn Unknown env config "manage-package-manager-versions". This will stop working in the next major version of npm.';
  const lineReporterFailure = (error: string): string =>
    [
      "",
      "Running 1 test using 1 worker",
      "",
      "[1/1] .reddoor-a11y-spec-i1jgmc/a11y.spec.ts:384:1 › a11y + hydration across configured routes",
      "  1) .reddoor-a11y-spec-i1jgmc/a11y.spec.ts:384:1 › a11y + hydration across configured routes ──────",
      "",
      `    Error: ${error}`,
      "    ╔════════════════════════════════════════════════════════════╗",
      "    ║ Looks like Playwright was just installed or updated.       ║",
      "    ╚════════════════════════════════════════════════════════════╝",
      "",
      "  1 failed",
    ].join("\n");

  it("names the missing browser and the command that installs it, not stderr's npm warning (#905)", async () => {
    const cwd = await tmpSite();
    const result = await a11yAudit({
      site: { path: cwd },
      spawn: async () => ({
        code: 1,
        stdout: lineReporterFailure(
          "browserType.launch: Executable doesn't exist at /home/op/.cache/ms-playwright/chromium_headless_shell-1243/chrome-headless-shell-linux64/chrome-headless-shell",
        ),
        stderr: NPM_WARN,
      }),
    });
    expect(result.status).toBe("fail");
    expect(result.summary).toBe(
      "a11y: Playwright's browser is not installed (no /home/op/.cache/ms-playwright/chromium_headless_shell-1243/chrome-headless-shell-linux64/chrome-headless-shell) — run `npx playwright install chromium` in the site",
    );
  });

  it("reads the missing browser through the colours a FORCE_COLOR terminal adds", async () => {
    const cwd = await tmpSite();
    const esc = String.fromCharCode(27);
    const result = await a11yAudit({
      site: { path: cwd },
      spawn: async () => ({
        code: 1,
        stdout: lineReporterFailure(
          `browserType.launch: Executable doesn't exist at ${esc}[1;2m/cache/chromium_headless_shell-1243/chrome-headless-shell${esc}[22m${esc}[39m`,
        ),
        stderr: "",
      }),
    });
    expect(result.summary).toContain(
      "(no /cache/chromium_headless_shell-1243/chrome-headless-shell)",
    );
  });

  it("names the spec's own error from stdout when no results were written", async () => {
    const cwd = await tmpSite();
    const result = await a11yAudit({
      site: { path: cwd },
      spawn: async () => ({
        code: 1,
        stdout: lineReporterFailure(
          "page.goto: net::ERR_CONNECTION_REFUSED at http://localhost:5173/",
        ),
        stderr: NPM_WARN,
      }),
    });
    expect(result.status).toBe("fail");
    expect(result.summary).toBe(
      "a11y: no results written (exit 1) — page.goto: net::ERR_CONNECTION_REFUSED at http://localhost:5173/",
    );
  });

  it("keeps the web server's own failure from stderr beside stdout's generic line", async () => {
    const cwd = await tmpSite();
    const result = await a11yAudit({
      site: { path: cwd },
      spawn: async () => ({
        code: 1,
        stdout: "\nError: Process from config.webServer was not able to start. Exit code: 1\n",
        stderr: [
          NPM_WARN,
          "[WebServer] error when starting dev server:",
          "[WebServer] Error: Port 5173 is already in use",
        ].join("\n"),
      }),
    });
    expect(result.status).toBe("fail");
    expect(result.summary).toBe(
      "a11y: no results written (exit 1) — Process from config.webServer was not able to start. Exit code: 1 — [WebServer] error when starting dev server: / [WebServer] Error: Port 5173 is already in use",
    );
  });

  it("keeps a failed build's cause when the build's warnings come before it (round 3)", async () => {
    const cwd = await tmpSite();
    const result = await a11yAudit({
      site: { path: cwd },
      spawn: async () => ({
        code: 1,
        stdout: "\nError: Process from config.webServer was not able to start. Exit code: 1\n",
        stderr: [
          NPM_WARN,
          "[WebServer] 12:01:02 [vite-plugin-svelte] src/lib/slices/Hero/index.svelte:14:4 A11y: <img> element should have an alt attribute",
          "[WebServer] 12:01:02 [vite-plugin-svelte] src/lib/slices/Cards/index.svelte:22:6 A11y: A form label must be associated with a control.",
          "[WebServer] x Build failed in 3.21s",
          "[WebServer] error during build:",
          '[WebServer] [vite]: Rollup failed to resolve import "@prismicio/svelte/kit" from "src/routes/+layout.svelte".',
        ].join("\n"),
      }),
    });
    expect(result.status).toBe("fail");
    expect(result.summary).toMatch(
      /^a11y: no results written \(exit 1\) — Process from config\.webServer was not able to start\. Exit code: 1 — …/,
    );
    expect(result.summary).toMatch(
      /\[WebServer\] error during build: \/ \[WebServer\] \[vite\]: Rollup failed to resolve import "@prismicio\/svelte\/kit" from "src\/routes\/\+layout\.svelte"\.$/,
    );
  });

  it("caps each half of the detail at 200 characters", async () => {
    const cwd = await tmpSite();
    const result = await a11yAudit({
      site: { path: cwd },
      spawn: async () => ({
        code: 1,
        stdout: lineReporterFailure(`locator.click: ${"a".repeat(400)}`),
        stderr: "b".repeat(400),
      }),
    });
    const expected = `locator.click: ${"a".repeat(400)}`.slice(0, 200);
    expect(result.summary).toBe(
      `a11y: no results written (exit 1) — ${expected} — …${"b".repeat(199)}`,
    );
  });

  // #1018: the failure shapes the first two rounds left untested.
  const summaryOf = async (stdout: string, stderr: string): Promise<string> => {
    const cwd = await tmpSite();
    const result = await a11yAudit({
      site: { path: cwd },
      spawn: async () => ({ code: 1, stdout, stderr }),
    });
    expect(result.status).toBe("fail");
    return result.summary;
  };

  it("names a TypeError from stdout, with its type, when stderr holds only npm warnings", async () => {
    expect(
      await summaryOf(
        lineReporterFailure(
          "TypeError: Cannot read properties of undefined (reading 'foo')",
        ).replace("Error: TypeError", "TypeError"),
        NPM_WARN,
      ),
    ).toBe(
      "a11y: no results written (exit 1) — TypeError: Cannot read properties of undefined (reading 'foo')",
    );
  });

  it.each([
    ["RangeError: Invalid array length"],
    ["ReferenceError: revealBelowFold is not defined"],
  ])("names any typed error from stdout, not only a TypeError: %s", async (error) => {
    expect(await summaryOf(`\n  1) a11y.spec.ts:1:1 › a11y\n\n    ${error}\n`, NPM_WARN)).toBe(
      `a11y: no results written (exit 1) — ${error}`,
    );
  });

  it("strips colour from stdout's error line", async () => {
    const esc = String.fromCharCode(27);
    expect(
      await summaryOf(
        `\n    Error: ${esc}[2mexpect(${esc}[22m${esc}[31mreceived${esc}[39m${esc}[2m).toBe(${esc}[22m${esc}[32mexpected${esc}[39m${esc}[2m)${esc}[22m\n`,
        NPM_WARN,
      ),
    ).toBe("a11y: no results written (exit 1) — expect(received).toBe(expected)");
  });

  it("names a test timeout from stdout", async () => {
    expect(
      await summaryOf(
        "\n  1) a11y.spec.ts:1:1 › a11y\n\n    Test timeout of 300000ms exceeded.\n\n  1 failed\n",
        NPM_WARN,
      ),
    ).toBe("a11y: no results written (exit 1) — Test timeout of 300000ms exceeded.");
  });

  it("takes the first error line on stdout, not a later one", async () => {
    expect(
      await summaryOf("    Error: the first failure\n\n    Error: a later failure\n", ""),
    ).toBe("a11y: no results written (exit 1) — the first failure");
  });

  it("strips colour from stderr, and drops a coloured npm warning", async () => {
    const esc = String.fromCharCode(27);
    const summary = await summaryOf(
      "",
      [
        `npm ${esc}[33mwarn${esc}[39m Unknown env config "manage-package-manager-versions".`,
        `[WebServer] ${esc}[1;31merror${esc}[39m during build:`,
      ].join("\n"),
    );
    expect(summary).toBe("a11y: no results written (exit 1) — [WebServer] error during build:");
  });

  it("drops blank stderr lines and trims each one", async () => {
    expect(
      await summaryOf("", "\n  [WebServer] first cause  \n\n   \n[WebServer] second cause\n"),
    ).toBe(
      "a11y: no results written (exit 1) — [WebServer] first cause / [WebServer] second cause",
    );
  });

  it("drops npm's older upper-case WARN lines too", async () => {
    expect(
      await summaryOf(
        "",
        "npm WARN config production Use `--omit=dev` instead.\nspec failed to compile",
      ),
    ).toBe("a11y: no results written (exit 1) — spec failed to compile");
  });

  it("finds a missing browser reported on stderr", async () => {
    expect(
      await summaryOf(
        "",
        "Error: browserType.launch: Executable doesn't exist at /cache/chromium-1243/chrome-linux/chrome",
      ),
    ).toBe(
      "a11y: Playwright's browser is not installed (no /cache/chromium-1243/chrome-linux/chrome) — run `npx playwright install chromium` in the site",
    );
  });

  it("skips when playwright is missing", async () => {
    const cwd = await tmpSite();
    const result = await a11yAudit({
      site: { path: cwd },
      spawn: async () => {
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      },
    });
    expect(result.status).toBe("skip");
  });

  it("writes a spec with a generous per-test timeout (survives many routes)", async () => {
    const cwd = await tmpSite();
    let specContents = "";
    await a11yAudit({
      site: { path: cwd },
      spawn: async (_cmd, args, opts) => {
        const specPath = args[args.length - 1] as string;
        specContents = await readFile(specPath, "utf-8");
        const out = join(opts?.cwd ?? cwd, ".reddoor-a11y");
        await mkdir(out, { recursive: true });
        await writeFile(
          join(out, "results.json"),
          JSON.stringify({ totalViolations: 0, byImpact: {} }),
          "utf-8",
        );
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    // Playwright's default per-test timeout is 30s; multi-route loops easily
    // exceed it. Ensure the generated spec raises the ceiling.
    expect(specContents).toMatch(/test\.setTimeout\s*\(/);
  });

  // Regression for the data-dynamiq 2026-06-09 blank-screen incident: build +
  // SSR succeeded, but client hydration threw a TDZ ReferenceError (a Svelte
  // 4->5 `run()` referencing a $state declared after it), wiping the page. axe
  // over /dev fixtures never saw it. The audit now smoke-loads `/` and fails on
  // any uncaught client-side exception.
  it("smoke-checks the homepage for client-side (hydration) errors", async () => {
    const cwd = await tmpSite();
    let specContents = "";
    await a11yAudit({
      site: { path: cwd },
      spawn: async (_cmd, args, opts) => {
        specContents = await readFile(args[args.length - 1] as string, "utf-8");
        const out = join(opts?.cwd ?? cwd, ".reddoor-a11y");
        await mkdir(out, { recursive: true });
        await writeFile(
          join(out, "results.json"),
          JSON.stringify({ totalViolations: 0, byImpact: {} }),
          "utf-8",
        );
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    // Registers an uncaught-exception listener and navigates the homepage.
    expect(specContents).toMatch(/pageerror/);
    expect(specContents).toMatch(/"path":\s*"\/"/);
  });

  it("fails when a client-error (hydration) violation is reported", async () => {
    const cwd = await tmpSite();
    const result = await a11yAudit({
      site: { path: cwd },
      spawn: playwrightSpawn(
        {
          totalViolations: 1,
          byImpact: { critical: 1 },
          violations: [{ id: "client-error", impact: "critical", route: "home" }],
        },
        1,
      ),
    });
    expect(result.status).toBe("fail");
  });

  // Regression for the caltex 2026-05-28 zombie-vite incident: relying on
  // the site's own playwright.config (port 5173, no strictPort) let the
  // audit silently probe a stale dev server. Hardening synthesizes its own
  // config with a freshly-allocated port + `--strictPort`.
  describe("port hardening (caltex zombie-vite regression)", () => {
    it("synthesizes a playwright config pinning the dev server to a free port with --strictPort", async () => {
      const cwd = await tmpSite();
      let capturedConfigPath: string | undefined;
      let capturedConfig = "";
      await a11yAudit({
        site: { path: cwd },
        spawn: async (_cmd, args, opts) => {
          const cfgArg = args.find((a) => a.startsWith("--config="));
          expect(cfgArg).toBeDefined();
          capturedConfigPath = cfgArg!.slice("--config=".length);
          capturedConfig = await readFile(capturedConfigPath, "utf-8");
          const out = join(opts?.cwd ?? cwd, ".reddoor-a11y");
          await mkdir(out, { recursive: true });
          await writeFile(
            join(out, "results.json"),
            JSON.stringify({ totalViolations: 0, byImpact: {} }),
            "utf-8",
          );
          return { code: 0, stdout: "", stderr: "" };
        },
      });
      // The synthesized config must force strictPort — without it, vite
      // happily bumps to a free port and the audit hits a zombie on 5173.
      expect(capturedConfig).toMatch(/--strictPort\b/);
      // The vite spawn port and the URL playwright polls must match —
      // otherwise we'd start vite on N and probe something else.
      const cmdPortMatch = capturedConfig.match(/--port\s+(\d+)/);
      expect(cmdPortMatch).not.toBeNull();
      const cmdPort = Number(cmdPortMatch![1]);
      const urlPortMatch = capturedConfig.match(/url:\s*"http:\/\/localhost:(\d+)/);
      expect(urlPortMatch).not.toBeNull();
      const urlPort = Number(urlPortMatch![1]);
      const baseUrlPortMatch = capturedConfig.match(/baseURL:\s*"http:\/\/localhost:(\d+)/);
      expect(baseUrlPortMatch).not.toBeNull();
      const baseUrlPort = Number(baseUrlPortMatch![1]);
      expect(cmdPort).toBe(urlPort);
      expect(cmdPort).toBe(baseUrlPort);
      // And the port must NOT be the historic 5173 — that's the zombie
      // failure surface the fix exists to eliminate.
      expect(cmdPort).not.toBe(5173);
      // reuseExistingServer:false ensures the audit owns the server lifecycle
      // (don't piggyback on something already listening).
      expect(capturedConfig).toMatch(/reuseExistingServer:\s*false/);
    });

    // Regression for caltex 2026-05-28 (0.10.5) dogfood: the synthesized
    // config lives in /tmp, so playwright's default webServer.cwd was the
    // tmp dir. `npm run vite:dev` then ENOENT'd on /tmp/.../package.json
    // before vite ever started. The config must pin webServer.cwd to the
    // site's path so npm finds the right project.
    it("pins webServer.cwd to the site's path so `npm run vite:dev` finds package.json", async () => {
      const cwd = await tmpSite();
      let capturedConfig = "";
      await a11yAudit({
        site: { path: cwd },
        spawn: async (_cmd, args, opts) => {
          const cfgArg = args.find((a) => a.startsWith("--config="));
          capturedConfig = await readFile(cfgArg!.slice("--config=".length), "utf-8");
          const out = join(opts?.cwd ?? cwd, ".reddoor-a11y");
          await mkdir(out, { recursive: true });
          await writeFile(
            join(out, "results.json"),
            JSON.stringify({ totalViolations: 0, byImpact: {} }),
            "utf-8",
          );
          return { code: 0, stdout: "", stderr: "" };
        },
      });
      // JSON.stringify escapes the path → `cwd: "/private/var/.../reddoor-a11y-test-XXX"`.
      expect(capturedConfig).toContain(`cwd: ${JSON.stringify(cwd)}`);
    });

    // Regression for caltex 2026-05-28 (0.10.6) dogfood: the spec file
    // does `import AxeBuilder from "@axe-core/playwright"`. Node resolves
    // from the spec's directory and walks up looking for node_modules. A
    // spec in /tmp finds no node_modules and the audit fails before any
    // test runs. Writing the specDir INSIDE site.path lets the walk-up
    // resolve to the site's installed dependencies.
    it("writes the specDir inside site.path so spec imports resolve via the site's node_modules", async () => {
      const cwd = await tmpSite();
      let capturedSpecPath: string | undefined;
      let capturedConfigPath: string | undefined;
      await a11yAudit({
        site: { path: cwd },
        spawn: async (_cmd, args, opts) => {
          capturedSpecPath = args[args.length - 1] as string;
          const cfgArg = args.find((a) => a.startsWith("--config="));
          capturedConfigPath = cfgArg!.slice("--config=".length);
          const out = join(opts?.cwd ?? cwd, ".reddoor-a11y");
          await mkdir(out, { recursive: true });
          await writeFile(
            join(out, "results.json"),
            JSON.stringify({ totalViolations: 0, byImpact: {} }),
            "utf-8",
          );
          return { code: 0, stdout: "", stderr: "" };
        },
      });
      expect(capturedSpecPath).toBeDefined();
      expect(capturedConfigPath).toBeDefined();
      // Both spec + synthesized config must live inside site.path so they
      // share the site's node_modules during module resolution.
      expect(capturedSpecPath!.startsWith(cwd + "/")).toBe(true);
      expect(capturedConfigPath!.startsWith(cwd + "/")).toBe(true);
    });
  });
});

// Real-route scanning (2026-08-01). The audit only ever axe-scanned two synthetic
// fixture pages, which is how a critical `image-alt` violation shipped to five
// production pages on gallerysonder with CI green throughout. A site opts in via
// `package.json#reddoor.a11yRoutes`; without the key nothing changes, because the
// audit runs with --fail-on-violations in the shared CI workflow and most of the
// fleet has pre-existing debt.
describe("audits/a11y — per-site real routes", () => {
  /** Capture the generated spec source instead of running Playwright. */
  function captureSpec(): { spawn: SpawnFn; source: () => string } {
    let src = "";
    const spawn: SpawnFn = async (_cmd, args, opts) => {
      const specPath = args[args.length - 1] as string;
      src = await readFile(specPath, "utf-8");
      const cwd = opts?.cwd ?? process.cwd();
      await mkdir(join(cwd, ".reddoor-a11y"), { recursive: true });
      await writeFile(
        join(cwd, ".reddoor-a11y", "results.json"),
        JSON.stringify({ totalViolations: 0, byImpact: {} }),
        "utf-8",
      );
      return { code: 0, stdout: "", stderr: "" };
    };
    return { spawn, source: () => src };
  }

  const writePkg = (dir: string, reddoor?: unknown) =>
    writeFile(
      join(dir, "package.json"),
      JSON.stringify(reddoor ? { name: "site", reddoor } : { name: "site" }),
    );

  it("scans only the fixtures when the site has not opted in", async () => {
    const cwd = await tmpSite();
    await writePkg(cwd);
    const { spawn, source } = captureSpec();
    const result = await a11yAudit({ site: { path: cwd }, spawn });
    expect(result.status).toBe("pass");

    const spec = source();
    expect(spec).toContain("/dev/a11y-fixtures");
    expect(spec).toContain("/dev/animate-in");
    // No real route smuggled into the axe list.
    expect(spec).not.toContain("/about");
  });

  it("adds the configured routes to the axe list, keeping the fixtures", async () => {
    const cwd = await tmpSite();
    await writePkg(cwd, { a11yRoutes: ["/", "/about", "/rsvp/euphorbia"] });
    const { spawn, source } = captureSpec();
    await a11yAudit({ site: { path: cwd }, spawn });

    const spec = source();
    expect(spec).toContain("/dev/a11y-fixtures");
    expect(spec).toContain("/dev/animate-in");
    expect(spec).toContain("/rsvp/euphorbia");
    expect(spec).toContain('"/about"');
  });

  it("names each configured route by its path so violations are attributable", async () => {
    const cwd = await tmpSite();
    await writePkg(cwd, { a11yRoutes: ["/rsvp/euphorbia"] });
    const { spawn, source } = captureSpec();
    await a11yAudit({ site: { path: cwd }, spawn });

    // The spec tags every violation with `route: name`, so the name has to
    // identify the page — an audit that reports "violation on route 3" is useless.
    expect(source()).toContain('{"path":"/rsvp/euphorbia","name":"/rsvp/euphorbia"}');
  });

  it("names a route with stored values by its path and those, long ones cut", async () => {
    const cwd = await tmpSite();
    await writePkg(cwd, {
      a11yRoutes: ["/", { path: "/", localStorage: { seen: "a\n b", long: "x".repeat(41) } }],
    });
    const { spawn, source } = captureSpec();
    await a11yAudit({ site: { path: cwd }, spawn });
    const spec = source();
    expect(spec).toContain('{"path":"/","name":"/"}');
    expect(spec).toContain(
      `{"path":"/","localStorage":{"seen":"a\\n b","long":"${"x".repeat(41)}"},` +
        `"name":"/ (localStorage seen=a b, long=${"x".repeat(40)}…)"}`,
    );
  });

  it("survives a malformed opt-in without changing behaviour", async () => {
    const cwd = await tmpSite();
    await writePkg(cwd, { a11yRoutes: "not-an-array" });
    const { spawn, source } = captureSpec();
    const result = await a11yAudit({ site: { path: cwd }, spawn });
    expect(result.status).toBe("pass");
    expect(source()).toContain("/dev/a11y-fixtures");
    expect(source()).not.toContain("not-an-array");
  });
});

// The summary string (#697). The merge above was always correct and always
// tested; what nothing asserted was the sentence the operator actually reads,
// which counted the fixture defaults instead of the list that ran. A site that
// opted in was told its routes had not — identical output to before the key
// existed — on the one command used to confirm the opt-in worked. Telling "2"
// from "2 + 0" needs a fixture whose config contributes routes, which is why no
// existing test could have caught it.
describe("audits/a11y — what the summary reports", () => {
  const writePkg = (dir: string, reddoor?: unknown) =>
    writeFile(
      join(dir, "package.json"),
      JSON.stringify(reddoor ? { name: "site", reddoor } : { name: "site" }),
    );

  const clean = () => playwrightSpawn({ totalViolations: 0, byImpact: {} }, 0);

  it("counts the routes that ran, not the fixture defaults", async () => {
    const cwd = await tmpSite();
    await writePkg(cwd, { a11yRoutes: ["/", "/es", "/about", "/es/about"] });
    const result = await a11yAudit({ site: { path: cwd }, spawn: clean() });

    // 2 fixtures + 4 configured. Before the fix this said "across 2 routes".
    expect(result.summary).toContain("across 6 routes");
    expect(result.summary).not.toContain("across 2 routes");
  });

  it("names the split, so the operator can see their own routes arrived", async () => {
    const cwd = await tmpSite();
    await writePkg(cwd, { a11yRoutes: ["/", "/es", "/about", "/es/about"] });
    const result = await a11yAudit({ site: { path: cwd }, spawn: clean() });
    expect(result.summary).toContain("(2 fixtures + 4 from package.json)");
  });

  it("leaves a site with no opt-in reading exactly as it did", async () => {
    // The whole fleet bar a handful is this case, and it should not churn.
    const cwd = await tmpSite();
    await writePkg(cwd);
    const result = await a11yAudit({ site: { path: cwd }, spawn: clean() });
    expect(result.summary).toBe("a11y: 0 violations across 2 routes (+1 hydration smoke)");
  });

  it("reports coverage on the fail path too, which carried no count at all", async () => {
    const cwd = await tmpSite();
    await writePkg(cwd, { a11yRoutes: ["/", "/about"] });
    const result = await a11yAudit({
      site: { path: cwd },
      spawn: playwrightSpawn(
        {
          totalViolations: 2,
          byImpact: { critical: 2 },
          violations: [
            { id: "image-alt", impact: "critical", route: "/" },
            { id: "image-alt", impact: "critical", route: "/about" },
          ],
        },
        1,
      ),
    });
    expect(result.status).toBe("fail");
    // Was bare "a11y: 2 violations" — no way to tell what it had covered.
    expect(result.summary).toBe(
      "a11y: 2 violations across 4 routes (2 fixtures + 2 from package.json) — image-alt on /, image-alt on /about",
    );
  });

  it("does not claim site routes when the key is present but unusable", async () => {
    // readSiteConfig rejects a non-array; the summary must not then advertise a
    // split that did not happen.
    const cwd = await tmpSite();
    await writePkg(cwd, { a11yRoutes: "not-an-array" });
    const result = await a11yAudit({ site: { path: cwd }, spawn: clean() });
    expect(result.summary).toBe("a11y: 0 violations across 2 routes (+1 hydration smoke)");
  });
});

// #680: a fixture route that 404s used to be scanned as if it existed — axe ran
// over the error page and the summary reported a count with no route and no
// rule, so a config problem read as a markup problem and was bisected as one.
describe("audits/a11y — a route that 404s is a missing route, not a scan (#680)", () => {
  const specCapturingSpawn = (sink: { spec: string }): SpawnFn => {
    return async (_cmd, args, opts) => {
      const specPath = args[args.length - 1] as string;
      sink.spec = await readFile(specPath, "utf-8");
      const out = join(opts?.cwd ?? process.cwd(), ".reddoor-a11y");
      await mkdir(out, { recursive: true });
      await writeFile(
        join(out, "results.json"),
        JSON.stringify({ totalViolations: 0, byImpact: {} }),
        "utf-8",
      );
      return { code: 0, stdout: "", stderr: "" };
    };
  };

  it("emits a spec that guards every axe navigation on a 200 and skips axe otherwise", async () => {
    const cwd = await tmpSite();
    const sink = { spec: "" };
    await a11yAudit({ site: { path: cwd }, spawn: specCapturingSpawn(sink) });
    // The navigation's response is captured, not discarded.
    expect(sink.spec).toMatch(/const response = await page\.goto\(path\)/);
    // A missing or non-200 response becomes its own violation id …
    expect(sink.spec).toMatch(/const verdict = classifyRouteResponse\(/);
    expect(sink.spec).toMatch(/if \(verdict === "missing"\)/);
    expect(sink.spec).toContain('id: "route-missing"');
    expect(sink.spec).toContain('impact: "serious"');
    // … whose help names the path and the status …
    expect(sink.spec).toMatch(/returned \$\{status === null \? "no response" : status\}/);
    // … and axe is NOT run over whatever the error page was.
    const guardAt = sink.spec.indexOf('id: "route-missing"');
    const continueAt = sink.spec.indexOf("continue;", guardAt);
    const axeAt = sink.spec.indexOf("new AxeBuilder({ page })", guardAt);
    expect(continueAt).toBeGreaterThan(guardAt);
    expect(axeAt).toBeGreaterThan(continueAt);
  });

  it("fails on a route-missing violation and names the route and status in the summary", async () => {
    const cwd = await tmpSite();
    const result = await a11yAudit({
      site: { path: cwd },
      spawn: playwrightSpawn(
        {
          totalViolations: 1,
          byImpact: { serious: 1 },
          violations: [
            {
              id: "route-missing",
              impact: "serious",
              route: "animate-in demo",
              help: "/dev/animate-in returned 404",
            },
          ],
        },
        1,
      ),
    });
    expect(result.status).toBe("fail");
    // Was "a11y: 1 violations across 2 routes" — no route, no rule, no status.
    expect(result.summary).toContain(
      "route-missing on animate-in demo (/dev/animate-in returned 404)",
    );
  });

  it("names the rule id and route for real axe violations too", async () => {
    const cwd = await tmpSite();
    const result = await a11yAudit({
      site: { path: cwd },
      spawn: playwrightSpawn(
        {
          totalViolations: 3,
          byImpact: { serious: 3 },
          violations: [
            { id: "color-contrast", impact: "serious", route: "a11y fixtures" },
            { id: "color-contrast", impact: "serious", route: "a11y fixtures" },
            { id: "image-alt", impact: "serious", route: "/" },
          ],
        },
        1,
      ),
    });
    expect(result.summary).toBe(
      "a11y: 3 violations across 2 routes — color-contrast ×2 on a11y fixtures, image-alt on /",
    );
  });
});

describe("audits/a11y — describeViolations", () => {
  it("groups identical rule+route pairs and caps the list", () => {
    const many = Array.from({ length: 9 }, (_, i) => ({
      id: `rule-${i}`,
      impact: "minor" as const,
      route: "/",
    }));
    const text = describeViolations(many);
    expect(text).toContain("rule-0 on /");
    expect(text).toContain("rule-5 on /");
    expect(text).not.toContain("rule-6 on /");
    expect(text).toMatch(/\+3 more$/);
  });

  it("carries the help text only for route-missing, where it holds the status", () => {
    const text = describeViolations([
      { id: "route-missing", impact: "serious", route: "x", help: "/x returned 404" },
      {
        id: "color-contrast",
        impact: "serious",
        route: "y",
        help: "Elements must have sufficient color contrast",
      },
    ]);
    expect(text).toBe("route-missing on x (/x returned 404), color-contrast on y");
  });

  // #2322: contrast-equal's help names the colours and the remedy, so it is
  // the finding, like contrast-unmeasured's.
  it("carries contrast-equal's help, which names the colours axe measured at 1:1", () => {
    expect(
      describeViolations([
        { id: "contrast-equal", impact: "serious", route: "contact", help: "1 element(s) …" },
      ]),
    ).toBe("contrast-equal on contact (1 element(s) …)");
  });

  // #100 review: an error thrown while the reveal pass ran is labelled with
  // that time window (not a cause) and kept apart from errors outside it.
  it("marks a client error thrown while the reveal pass ran, and never folds it into one thrown outside it", () => {
    const line = describeViolations([
      { id: "client-error", impact: "critical", route: "/", help: "boom" },
      {
        id: "client-error",
        impact: "critical",
        route: "/",
        help: "while the reveal pass ran: map failed",
      },
      {
        id: "client-error",
        impact: "critical",
        route: "/",
        help: "while the reveal pass ran: map failed again",
      },
    ]);
    expect(line).toBe("client-error on /, client-error ×2 on / (while the reveal pass ran)");
  });

  it("is empty for no violations", () => {
    expect(describeViolations([])).toBe("");
  });
});

/**
 * #948: the axe scan runs on a production build, never on `vite dev`. Under dev
 * the spec usually scanned the server-rendered page before the bundle
 * hydrated, so the count depended on a race (191, 201, 191, 208, 191 contrast
 * nodes on roalson-interests' `/dev/a11y-fixtures` across five cold runs,
 * against 208 hydrated). The build is made with `VITE_REDDOOR_GATE_FIXTURES=1`,
 * which the site's `/dev` guard reads at build time, so the fixtures exist in
 * the bundle the scan opens.
 *
 * gateServer (#700) survives for the hydration smoke only: absent, the smoke
 * keeps a dev server on its own port; `"preview"`, it shares the preview.
 */
describe("audits/a11y — the axe scan runs on the production preview (#948, #700)", () => {
  function capture(): { spawn: SpawnFn; spec: () => string; config: () => string } {
    let specSrc = "";
    let configSrc = "";
    const spawn: SpawnFn = async (_cmd, args, opts) => {
      specSrc = await readFile(args[args.length - 1] as string, "utf-8");
      const cfgArg = args.find((a) => a.startsWith("--config="));
      configSrc = await readFile(cfgArg!.slice("--config=".length), "utf-8");
      const cwd = opts?.cwd ?? process.cwd();
      await mkdir(join(cwd, ".reddoor-a11y"), { recursive: true });
      await writeFile(
        join(cwd, ".reddoor-a11y", "results.json"),
        JSON.stringify({ totalViolations: 0, byImpact: {} }),
        "utf-8",
      );
      return { code: 0, stdout: "", stderr: "" };
    };
    return { spawn, spec: () => specSrc, config: () => configSrc };
  }

  const writePkg = (dir: string, reddoor?: unknown) =>
    writeFile(
      join(dir, "package.json"),
      JSON.stringify(reddoor ? { name: "site", reddoor } : { name: "site" }),
    );

  const devPortOf = (config: string) => Number(config.match(/vite:dev -- --port (\d+)/)![1]);
  const previewPortOf = (config: string) =>
    Number(config.match(/npm run preview -- --port (\d+)/)![1]);
  const baseURLPortOf = (config: string) =>
    Number(config.match(/baseURL:\s*"http:\/\/localhost:(\d+)"/)![1]);
  /** The one webServer block whose command contains `needle`. */
  const serverBlock = (config: string, needle: string) =>
    config.match(new RegExp(`\\{(?:[^{}]|\\{[^{}]*\\})*${needle}(?:[^{}]|\\{[^{}]*\\})*\\}`))![0];

  // #2312: vite 8.4 refuses a second `vite dev` or `vite preview` for the same
  // project, so this audit's servers died beside the lighthouse audit's dev
  // server, the smoke gate's, or a developer's `pnpm dev`. vite 8.3 rejects
  // the flag, so it follows the site's installed version.
  const withVite = async (cwd: string, version: string) => {
    await mkdir(join(cwd, "node_modules", "vite"), { recursive: true });
    await writeFile(
      join(cwd, "node_modules", "vite", "package.json"),
      JSON.stringify({ name: "vite", version }),
    );
  };

  it("passes --bypass-lock to both servers when the site's vite is 8.4 (#2312)", async () => {
    const cwd = await tmpSite();
    await writePkg(cwd);
    await withVite(cwd, "8.4.0");
    const { spawn, config } = capture();
    await a11yAudit({ site: { path: cwd }, spawn });
    expect(serverBlock(config(), "npm run preview")).toContain(
      `command: "npm run build && npm run preview -- --port ${previewPortOf(config())} --strictPort --bypass-lock"`,
    );
    expect(serverBlock(config(), "vite:dev")).toContain(
      `command: "npm run vite:dev -- --port ${devPortOf(config())} --strictPort --bypass-lock"`,
    );
  });

  it("never passes --bypass-lock to vite 8.3, which rejects it (#2312)", async () => {
    const cwd = await tmpSite();
    await writePkg(cwd);
    await withVite(cwd, "8.3.8");
    const { spawn, config } = capture();
    await a11yAudit({ site: { path: cwd }, spawn });
    expect(config()).toContain("npm run vite:dev -- --port");
    expect(config()).not.toContain("--bypass-lock");
  });

  for (const gate of [undefined, "preview", "prod"] as const) {
    const label = gate === undefined ? "default" : `gateServer: ${JSON.stringify(gate)}`;

    it(`${label}: baseURL, which the axe loop navigates against, is the preview`, async () => {
      const cwd = await tmpSite();
      await writePkg(cwd, gate === undefined ? undefined : { gateServer: gate });
      const { spawn, spec, config } = capture();
      const result = await a11yAudit({ site: { path: cwd }, spawn });
      expect(result.status).toBe("pass");
      expect(baseURLPortOf(config())).toBe(previewPortOf(config()));
      expect(spec()).toContain("/dev/a11y-fixtures");
    });

    it(`${label}: the preview is a fresh build made with the fixture flag`, async () => {
      const cwd = await tmpSite();
      await writePkg(cwd, gate === undefined ? undefined : { gateServer: gate });
      const { spawn, config } = capture();
      await a11yAudit({ site: { path: cwd }, spawn });
      const preview = previewPortOf(config());
      const block = serverBlock(config(), "npm run preview");
      expect(block).toContain(
        `command: "npm run build && npm run preview -- --port ${preview} --strictPort"`,
      );
      expect(block).toContain(`env: {"${GATE_FIXTURES_ENV}":"1"}`);
      expect(GATE_FIXTURES_ENV).toBe("VITE_REDDOOR_GATE_FIXTURES");
    });

    it(`${label}: the preview is probed on ${PREVIEW_PROBE_ROUTE}, never a fixture`, async () => {
      const cwd = await tmpSite();
      await writePkg(cwd, gate === undefined ? undefined : { gateServer: gate });
      const { spawn, config } = capture();
      await a11yAudit({ site: { path: cwd }, spawn });
      const preview = previewPortOf(config());
      expect(serverBlock(config(), "npm run preview")).toContain(
        `url: "http://localhost:${preview}/_app/version.json"`,
      );
    });

    it(`${label}: the playwright spawn gets a budget that covers the build`, async () => {
      const cwd = await tmpSite();
      await writePkg(cwd, gate === undefined ? undefined : { gateServer: gate });
      let budget = 0;
      await a11yAudit({
        site: { path: cwd },
        spawn: async (_cmd, _args, opts) => {
          budget = opts?.timeoutMs ?? 0;
          const out = join(opts?.cwd ?? cwd, ".reddoor-a11y");
          await mkdir(out, { recursive: true });
          await writeFile(
            join(out, "results.json"),
            JSON.stringify({ totalViolations: 0, byImpact: {} }),
          );
          return { code: 0, stdout: "", stderr: "" };
        },
      });
      expect(budget).toBe(10 * 60_000);
    });
  }

  it("default: the hydration smoke keeps a dev server on its own port", async () => {
    const cwd = await tmpSite();
    await writePkg(cwd);
    const { spawn, spec, config } = capture();
    await a11yAudit({ site: { path: cwd }, spawn });

    expect(config()).toMatch(/webServer:\s*\[/);
    const dev = devPortOf(config());
    expect(dev).not.toBe(previewPortOf(config()));
    expect(serverBlock(config(), "vite:dev")).not.toContain("env:");
    // Absolute, or the smoke would fall back to baseURL — the preview — and
    // stop being the dev-server smoke this site has not opted out of.
    expect(spec()).toContain(`const SMOKE_ORIGIN = "http://localhost:${dev}";`);
  });

  it("an unrecognized gateServer value keeps the smoke on dev", async () => {
    const cwd = await tmpSite();
    await writePkg(cwd, { gateServer: "prod" });
    const { spawn, config } = capture();
    await a11yAudit({ site: { path: cwd }, spawn });
    expect(config()).toContain("npm run vite:dev -- --port");
  });

  it("gateServer preview: one server for both, and no dev server at all", async () => {
    const cwd = await tmpSite();
    await writePkg(cwd, { gateServer: "preview" });
    const { spawn, spec, config } = capture();
    await a11yAudit({ site: { path: cwd }, spawn });
    expect(config()).toMatch(/webServer:\s*\{/);
    expect(config()).not.toContain("vite:dev");
    expect(spec()).toContain(`const SMOKE_ORIGIN = "";`);
  });

  it("every server keeps --strictPort, the site cwd and never-reuse", async () => {
    const cwd = await tmpSite();
    await writePkg(cwd);
    const { spawn, config } = capture();
    await a11yAudit({ site: { path: cwd }, spawn });

    expect(config().match(/--strictPort/g)).toHaveLength(2);
    expect(config().match(/reuseExistingServer:\s*false/g)).toHaveLength(2);
    expect(config().match(new RegExp(`cwd: ${JSON.stringify(cwd)}`, "g"))).toHaveLength(2);
  });

  // #697's lesson: an opt-in that does not say it took effect gets reverted as
  // broken. The summary is the one line an operator reads to confirm it.
  it("gateServer preview: the summary says the smoke ran against a production build", async () => {
    const cwd = await tmpSite();
    await writePkg(cwd, { gateServer: "preview" });
    const result = await a11yAudit({
      site: { path: cwd },
      spawn: playwrightSpawn({ totalViolations: 0, byImpact: {} }, 0),
    });
    expect(result.summary).toMatch(/production preview/);
  });

  it("default: the summary is unchanged", async () => {
    const cwd = await tmpSite();
    await writePkg(cwd);
    const result = await a11yAudit({
      site: { path: cwd },
      spawn: playwrightSpawn({ totalViolations: 0, byImpact: {} }, 0),
    });
    expect(result.summary).toBe("a11y: 0 violations across 2 routes (+1 hydration smoke)");
  });

  // A /dev guard from before #948 refuses every non-dev build, the gate's too.
  // That must fail — a fixture that is in the tree and 404s is #680's case —
  // and the summary must name the guard, not only the route.
  it("fails when a fixture 404s on the preview, and names the guard and the flag", async () => {
    const cwd = await tmpSite();
    await writePkg(cwd);
    const result = await a11yAudit({
      site: { path: cwd },
      spawn: playwrightSpawn(
        {
          totalViolations: 2,
          byImpact: { serious: 2 },
          violations: [
            {
              id: "route-missing",
              impact: "serious",
              route: "a11y fixtures",
              help: "/dev/a11y-fixtures returned 404",
            },
            {
              id: "route-missing",
              impact: "serious",
              route: "animate-in demo",
              help: "/dev/animate-in returned 404",
            },
          ],
        },
        1,
      ),
    });
    expect(result.status).toBe("fail");
    expect(result.summary).toContain(
      "the /dev fixtures 404 on the gate's build (a11y fixtures, animate-in demo)",
    );
    expect(result.summary).toContain("VITE_REDDOOR_GATE_FIXTURES=1");
  });

  it("does not blame the guard for a site route's 404, or a fixture's 500", async () => {
    const cwd = await tmpSite();
    await writePkg(cwd, { a11yRoutes: ["/about"] });
    const result = await a11yAudit({
      site: { path: cwd },
      spawn: playwrightSpawn(
        {
          totalViolations: 2,
          byImpact: { serious: 2 },
          violations: [
            {
              id: "route-missing",
              impact: "serious",
              route: "/about",
              help: "/about returned 404",
            },
            {
              id: "route-missing",
              impact: "serious",
              route: "a11y fixtures",
              help: "/dev/a11y-fixtures returned 500",
            },
          ],
        },
        1,
      ),
    });
    expect(result.status).toBe("fail");
    expect(result.summary).not.toContain("gate's build");
  });
});

/**
 * #863 — sentinel awareness. The route-status guard (#680) is right that a
 * configured route returning non-200 is a config problem. What it did not know
 * is that a 404 on `/` is the DESIGNED answer for a clone still carrying the
 * starter's `your-prismic-repo-name`: there is no Prismic repository behind it
 * until `/new-site` step 6, so `getByUID("page","home")` cannot resolve.
 *
 * Every new site passes through that window — step 3c points the gates at real
 * routes, step 6 wires Prismic — and in it the first maintenance PR failed on
 * `route-missing on / (/ returned 404)`, which is not a defect in the site.
 *
 * The danger in fixing it is fixing it too broadly. reddoor-starter sits on the
 * sentinel PERMANENTLY, and it is the repo the `/dev/*` fixtures live in; a rule
 * that tolerated any 404 on a placeholder site would stop checking the fixtures
 * exactly where they are defined. So the two 404 flavours are tested together,
 * on the same site, in both directions.
 */
describe("audits/a11y — a placeholder-repo 404 is the designed answer (#863)", () => {
  const writePkg = (dir: string, reddoor: unknown) =>
    writeFile(join(dir, "package.json"), JSON.stringify({ name: "site", reddoor }));

  const writePrismic = (dir: string, repositoryName: string, file = "slicemachine.config.json") =>
    writeFile(join(dir, file), JSON.stringify({ repositoryName, libraries: ["./src/lib/slices"] }));

  function captureSpec(sink: { spec: string }, artifact: A11yArtifact): SpawnFn {
    return async (_cmd, args, opts) => {
      sink.spec = await readFile(args[args.length - 1] as string, "utf-8");
      const out = join(opts?.cwd ?? process.cwd(), ".reddoor-a11y");
      await mkdir(out, { recursive: true });
      await writeFile(join(out, "results.json"), JSON.stringify(artifact), "utf-8");
      return { code: artifact.totalViolations > 0 ? 1 : 0, stdout: "", stderr: "" };
    };
  }

  type SpecPage = { path: string; name: string; placeholder404Ok?: boolean };
  const pagesOf = (spec: string): SpecPage[] => {
    const matched = spec.match(/\nconst pages = (\[.*?\]);\n/)?.[1];
    // Not a soft fallback: if the spec stops declaring `pages` the way this
    // reads it, every assertion below would quietly measure an empty list.
    if (!matched) throw new Error("generated spec has no `const pages = [...]` line");
    return JSON.parse(matched) as SpecPage[];
  };

  async function specFor(repo: string | null, routes: string[]): Promise<string> {
    const cwd = await tmpSite();
    await writePkg(cwd, { a11yRoutes: routes });
    if (repo) await writePrismic(cwd, repo);
    const sink = { spec: "" };
    await a11yAudit({
      site: { path: cwd },
      spawn: captureSpec(sink, { totalViolations: 0, byImpact: {} }),
    });
    return sink.spec;
  }

  // The decision itself, as a table. This is the function the spec runs — see
  // the identity test below — so this table is evidence about the shipped
  // guard, not about a transcription of it.
  it("classifies: 200 scans, a tolerated 404 skips, everything else is still missing", () => {
    expect(classifyRouteResponse({ status: 200, placeholder404Ok: false })).toBe("scan");
    expect(classifyRouteResponse({ status: 200, placeholder404Ok: true })).toBe("scan");
    // The one new branch.
    expect(classifyRouteResponse({ status: 404, placeholder404Ok: true })).toBe("skip");
    // #680's behaviour, untouched.
    expect(classifyRouteResponse({ status: 404, placeholder404Ok: false })).toBe("missing");
    // "No content yet" is a 404. A placeholder site whose dev server throws, or
    // whose navigation dies, is still broken — blanket non-200 tolerance would
    // swallow both.
    expect(classifyRouteResponse({ status: 500, placeholder404Ok: true })).toBe("missing");
    expect(classifyRouteResponse({ status: 503, placeholder404Ok: true })).toBe("missing");
    expect(classifyRouteResponse({ status: null, placeholder404Ok: true })).toBe("missing");
  });

  it("the generated spec runs that exact function, not a copy of it", async () => {
    const spec = await specFor("your-prismic-repo-name", ["/"]);
    expect(spec).toContain(classifyRouteResponse.toString());
  });

  it("marks the site's own routes tolerable and the /dev fixtures never", async () => {
    const pages = pagesOf(await specFor("your-prismic-repo-name", ["/", "/about"]));
    expect(pages.map((p) => [p.path, p.placeholder404Ok === true])).toEqual([
      ["/dev/a11y-fixtures", false],
      ["/dev/animate-in", false],
      ["/", true],
      ["/about", true],
    ]);
  });

  it("marks nothing on a site wired to a real Prismic repository", async () => {
    const pages = pagesOf(await specFor("caltex-industrial", ["/"]));
    expect(pages.some((p) => p.placeholder404Ok === true)).toBe(false);
  });

  it("marks nothing when the site has no Prismic config at all", async () => {
    const pages = pagesOf(await specFor(null, ["/"]));
    expect(pages.some((p) => p.placeholder404Ok === true)).toBe(false);
  });

  // The trap this test exists for: `PLACEHOLDER_REPOSITORY_NAMES` in
  // src/prismic/models/config.ts also holds `reddoor-wireframer`, and
  // data-dynamiq really is served from it — the repository resolves and has
  // published documents. Reusing that list here would hand a LIVE production
  // site permanent, silent tolerance of a 404 on its homepage.
  it("does not treat reddoor-wireframer as a placeholder — data-dynamiq renders from it", async () => {
    const pages = pagesOf(await specFor("reddoor-wireframer", ["/"]));
    expect(pages.some((p) => p.placeholder404Ok === true)).toBe(false);
  });

  // The whole loop, both flavours, on the SAME freshly bootstrapped site: the
  // real pages array the audit generated, run through the real classifier.
  it("on one placeholder site: / skips, and a fixture 404 on that same site does not", async () => {
    const pages = pagesOf(await specFor("your-prismic-repo-name", ["/"]));
    const run = (statusOf: (p: SpecPage) => number) =>
      pages.map((p) =>
        classifyRouteResponse({
          status: statusOf(p),
          placeholder404Ok: p.placeholder404Ok === true,
        }),
      );

    // Known-good input — a site between /new-site step 3c and step 6. Fixtures
    // serve (the #717 /dev guard is inert under `vite dev`); `/` has no content.
    expect(run((p) => (p.path === "/" ? 404 : 200))).toEqual(["scan", "scan", "skip"]);

    // The real defect on that same site: a fixture route stops answering.
    expect(run((p) => (p.path === "/" || p.path.startsWith("/dev/") ? 404 : 200))).toEqual([
      "missing",
      "missing",
      "skip",
    ]);

    // And the tolerance does not widen into "any non-200 on a placeholder
    // site": a homepage that 500s is a crash, not an absence of content.
    expect(run((p) => (p.path === "/" ? 500 : 200))).toEqual(["scan", "scan", "missing"]);
  });

  // PASS PROOF, end to end. A skip must not be able to read as a scan: the
  // count becomes "2 of 3" and the note names the route and the reason.
  it("passes on the placeholder 404 and says out loud that the route was not scanned", async () => {
    const cwd = await tmpSite();
    await writePkg(cwd, { a11yRoutes: ["/"] });
    await writePrismic(cwd, "your-prismic-repo-name");
    const result = await a11yAudit({
      site: { path: cwd },
      spawn: playwrightSpawn({
        totalViolations: 0,
        byImpact: {},
        violations: [],
        skipped: [{ route: "/", path: "/", status: 404, reason: "placeholder Prismic repo" }],
      }),
    });
    expect(result.status).toBe("pass");
    expect(result.summary).toBe(
      "a11y: 0 violations across 2 of 3 routes " +
        "(2 fixtures + 1 from package.json; 1 skipped: / — placeholder Prismic repo) " +
        "(+1 hydration smoke)",
    );
    // #910 stored the summary's "2 of 3". P1-78c (operator, 2026-10-27): a skip
    // the site declared leaves the total too, so the run reads complete and the
    // ladder can raise its violations. The summary above still says "2 of 3".
    expect((result.details as { routes?: unknown }).routes).toEqual({ scanned: 2, total: 2 });
  });

  // P1-78c: the other declared reason, an absent fixture, leaves the total too. This site has
  // no src/routes tree, so the audit cannot tell the fixture is absent and holds no undeclared
  // absence to keep in the total (#910); the spec never writes this reason for such a site.
  it("stores a run that skipped only an absent fixture as complete", async () => {
    const cwd = await tmpSite();
    await writePkg(cwd, { a11yRoutes: ["/"] });
    const result = await a11yAudit({
      site: { path: cwd },
      spawn: playwrightSpawn({
        totalViolations: 0,
        byImpact: {},
        violations: [],
        skipped: [
          {
            route: "animate-in demo",
            path: "/dev/animate-in",
            status: 404,
            reason: "fixture not in this site's source",
          },
        ],
      }),
    });
    expect((result.details as { routes?: unknown }).routes).toEqual({ scanned: 2, total: 2 });
  });

  // FAIL PROOF for the same rule: a skip with any other reason is missing
  // coverage and stays in the total, so the run still reads partial.
  it("keeps a skip with an undeclared reason in the total", async () => {
    const cwd = await tmpSite();
    await writePkg(cwd, { a11yRoutes: ["/"] });
    const result = await a11yAudit({
      site: { path: cwd },
      spawn: playwrightSpawn({
        totalViolations: 0,
        byImpact: {},
        violations: [],
        skipped: [{ route: "/", path: "/", status: 404, reason: "some new reason" }],
      }),
    });
    expect((result.details as { routes?: unknown }).routes).toEqual({ scanned: 2, total: 3 });
  });

  // FAIL PROOF, end to end, on the SAME configuration: the fixture 404 is not
  // covered by the sentinel and still fails serious.
  it("still fails on a fixture 404 on a placeholder site", async () => {
    const cwd = await tmpSite();
    await writePkg(cwd, { a11yRoutes: ["/"] });
    await writePrismic(cwd, "your-prismic-repo-name");
    const result = await a11yAudit({
      site: { path: cwd },
      spawn: playwrightSpawn(
        {
          totalViolations: 1,
          byImpact: { serious: 1 },
          violations: [
            {
              id: "route-missing",
              impact: "serious",
              route: "a11y fixtures",
              help: "/dev/a11y-fixtures returned 404",
            },
          ],
          skipped: [{ route: "/", path: "/", status: 404, reason: "placeholder Prismic repo" }],
        },
        1,
      ),
    });
    expect(result.status).toBe("fail");
    // Both facts survive into the one line CI and the cockpit read.
    expect(result.summary).toBe(
      "a11y: 1 violations across 2 of 3 routes " +
        "(2 fixtures + 1 from package.json; 1 skipped: / — placeholder Prismic repo) " +
        "— route-missing on a11y fixtures (/dev/a11y-fixtures returned 404); " +
        "the /dev fixtures 404 on the gate's build (a11y fixtures): " +
        "src/routes/dev/+layout.server.ts must serve them when VITE_REDDOOR_GATE_FIXTURES=1 " +
        "is set at build time — see reddoor-starter's guard",
    );
  });

  // #680, unchanged where it matters most: a real site's broken homepage.
  it("still fails on a 404 on a site wired to a real Prismic repository", async () => {
    const cwd = await tmpSite();
    await writePkg(cwd, { a11yRoutes: ["/"] });
    await writePrismic(cwd, "caltex-industrial");
    const result = await a11yAudit({
      site: { path: cwd },
      spawn: playwrightSpawn(
        {
          totalViolations: 1,
          byImpact: { serious: 1 },
          violations: [
            { id: "route-missing", impact: "serious", route: "/", help: "/ returned 404" },
          ],
        },
        1,
      ),
    });
    expect(result.status).toBe("fail");
    expect(result.summary).toBe(
      "a11y: 1 violations across 3 routes (2 fixtures + 1 from package.json) " +
        "— route-missing on / (/ returned 404)",
    );
  });

  it("a run that skipped nothing keeps its summary byte-for-byte", async () => {
    const cwd = await tmpSite();
    await writePkg(cwd, { a11yRoutes: ["/"] });
    await writePrismic(cwd, "your-prismic-repo-name");
    const result = await a11yAudit({
      site: { path: cwd },
      // The site is on the sentinel, but `/` answered 200 — nothing to skip.
      spawn: playwrightSpawn({ totalViolations: 0, byImpact: {}, violations: [], skipped: [] }),
    });
    expect(result.summary).toBe(
      "a11y: 0 violations across 3 routes (2 fixtures + 1 from package.json) (+1 hydration smoke)",
    );
  });
});

describe("audits/a11y — describeSkipped", () => {
  const skip = (route: string, reason = "placeholder Prismic repo") => ({
    route,
    path: route,
    status: 404,
    reason,
  });

  it("is empty when nothing was skipped", () => {
    expect(describeSkipped([])).toBe("");
  });

  it("names the route and the reason", () => {
    expect(describeSkipped([skip("/")])).toBe("1 skipped: / — placeholder Prismic repo");
  });

  it("caps the named list and keeps the count honest", () => {
    const many = ["/", "/a", "/b", "/c", "/d", "/e"].map((r) => skip(r));
    expect(describeSkipped(many)).toBe(
      "6 skipped: /, /a, /b, /c, +2 more — placeholder Prismic repo",
    );
  });

  it("does not repeat one reason per route", () => {
    expect(describeSkipped([skip("/"), skip("/about")])).toBe(
      "2 skipped: /, /about — placeholder Prismic repo",
    );
  });
});

/**
 * #900 — a fixture route the site does not define is not a missing route.
 *
 * The route-status guard (#680) is right that a configured route returning a
 * 404 is a config problem. It assumed every site defines both built-in
 * fixtures. Eight do not: seven ship no `animateIn` action at all, so
 * `/dev/animate-in` exercises code that is not there, and the eighth
 * (reddoor-website) ships the action without the fixture. All eight were green
 * only while their pinned `@reddoorla/maintenance` predated #807.
 *
 * Skipping that 404 is right. Skipping it SILENTLY is not, and that is the
 * whole shape of this block. Absence is inferred from the tree being audited,
 * and a tree cannot tell "never had it" from "deleted last Tuesday" — the
 * second used to be a loud red on the seventeen sites that do ship the
 * fixture, and this repo's own CLAUDE.md names a merge that deletes starter
 * files as "clean, CONFLICT-FREE removals" with nothing to warn you. So an
 * undeclared absence is a `warn`, and `package.json#reddoor.absentFixtures` is
 * how a site says "on purpose" and earns its clean pass back.
 */
describe("audits/a11y — a fixture the site does not define is not a missing route (#900)", () => {
  const writePkg = (dir: string, reddoor: unknown) =>
    writeFile(join(dir, "package.json"), JSON.stringify({ name: "site", reddoor }));

  /** Give the temp site a real `src/routes` tree holding exactly `names` under /dev. */
  async function writeDevFixtures(
    dir: string,
    names: string[],
    prefix: string[] = [],
  ): Promise<void> {
    await mkdir(join(dir, "src", "routes"), { recursive: true });
    for (const name of names) {
      const routeDir = join(dir, "src", "routes", ...prefix, "dev", name);
      await mkdir(routeDir, { recursive: true });
      await writeFile(join(routeDir, "+page.svelte"), "<h1>fixture</h1>");
    }
  }

  function captureSpec(sink: { spec: string }, artifact: A11yArtifact): SpawnFn {
    return async (_cmd, args, opts) => {
      sink.spec = await readFile(args[args.length - 1] as string, "utf-8");
      const out = join(opts?.cwd ?? process.cwd(), ".reddoor-a11y");
      await mkdir(out, { recursive: true });
      await writeFile(join(out, "results.json"), JSON.stringify(artifact), "utf-8");
      return { code: artifact.totalViolations > 0 ? 1 : 0, stdout: "", stderr: "" };
    };
  }

  const CLEAN: A11yArtifact = { totalViolations: 0, byImpact: {} };
  const SKIPPED_ANIMATE = {
    route: "animate-in demo",
    path: "/dev/animate-in",
    status: 404,
    reason: "fixture not in this site's source",
  };

  type SpecPage = {
    path: string;
    name: string;
    placeholder404Ok?: boolean;
    sourceAbsent?: boolean;
  };
  const pagesOf = (spec: string): SpecPage[] => {
    const matched = spec.match(/\nconst pages = (\[.*?\]);\n/)?.[1];
    if (!matched) throw new Error("generated spec has no `const pages = [...]` line");
    return JSON.parse(matched) as SpecPage[];
  };

  let siteDir = "";
  async function auditSite(
    build: (dir: string) => Promise<void>,
    artifact: A11yArtifact = CLEAN,
  ): Promise<{ pages: SpecPage[]; result: Awaited<ReturnType<typeof a11yAudit>> }> {
    const cwd = await tmpSite();
    siteDir = cwd;
    await build(cwd);
    const sink = { spec: "" };
    const result = await a11yAudit({ site: { path: cwd }, spawn: captureSpec(sink, artifact) });
    // An empty `pages` means no spec was generated — the audit failed before
    // Playwright. Tests must assert the full list rather than `.some()`, or a
    // fast-fail satisfies them vacuously.
    return { pages: sink.spec ? pagesOf(sink.spec) : [], result };
  }

  // The decision itself, as a table, on the function the spec actually runs.
  it("classifies: a 404 on an absent fixture skips, and every other 404 is still missing", () => {
    expect(
      classifyRouteResponse({ status: 404, placeholder404Ok: false, sourceAbsent: true }),
    ).toBe("skip");
    // #680's behaviour, untouched: the fixture is in the tree and does not answer.
    expect(
      classifyRouteResponse({ status: 404, placeholder404Ok: false, sourceAbsent: false }),
    ).toBe("missing");
    // Absence tolerates a 404 and nothing else. A route with no source that
    // answers 500 means the dev server is broken, not that the route is absent.
    expect(
      classifyRouteResponse({ status: 500, placeholder404Ok: false, sourceAbsent: true }),
    ).toBe("missing");
    expect(
      classifyRouteResponse({ status: null, placeholder404Ok: false, sourceAbsent: true }),
    ).toBe("missing");
    // An absent route that somehow serves is scanned — skipping a 200 would
    // discard a real scan, and it is why a false "absent" costs nothing.
    expect(
      classifyRouteResponse({ status: 200, placeholder404Ok: false, sourceAbsent: true }),
    ).toBe("scan");
    // Omitting the field entirely is the pre-#900 shape and must not change.
    expect(classifyRouteResponse({ status: 404, placeholder404Ok: false })).toBe("missing");
  });

  // PASS CONTROL for the source check. Without it the marking could be
  // unconditional and every test below would still pass.
  it("marks nothing on a site that defines both fixtures", async () => {
    const { pages, result } = await auditSite(async (dir) => {
      await writePkg(dir, {});
      await writeDevFixtures(dir, ["a11y-fixtures", "animate-in"]);
    });
    expect(pages.map((p) => [p.path, p.sourceAbsent === true])).toEqual([
      ["/dev/a11y-fixtures", false],
      ["/dev/animate-in", false],
    ]);
    expect(result.status).toBe("pass");
  });

  it("marks only the fixture the site does not define", async () => {
    const { pages } = await auditSite(async (dir) => {
      await writePkg(dir, {});
      await writeDevFixtures(dir, ["a11y-fixtures"]);
    });
    expect(pages.map((p) => [p.path, p.sourceAbsent === true])).toEqual([
      ["/dev/a11y-fixtures", false],
      ["/dev/animate-in", true],
    ]);
  });

  // The heart of it: an inferred absence is never a silent pass.
  it("warns — not passes — when the absence is only inferred from the tree", async () => {
    const { result } = await auditSite(
      async (dir) => {
        await writePkg(dir, {});
        await writeDevFixtures(dir, ["a11y-fixtures"]);
      },
      { totalViolations: 0, byImpact: {}, skipped: [SKIPPED_ANIMATE] },
    );
    expect(result.status).toBe("warn");
    expect(result.summary).toContain("1 of 2 routes");
    expect(result.summary).toContain("animate-in demo");
    expect(result.summary).toContain("fixture not in this site's source");
  });

  // #910 stored the summary's "1 of 2"; P1-78c (operator, 2026-10-27) takes a
  // declared skip out of the stored total, while the summary keeps "1 of 2".
  it("puts the scanned and total route counts on details, a declared skip out of both (#910, P1-78c)", async () => {
    const { result } = await auditSite(
      async (dir) => {
        await writePkg(dir, { absentFixtures: ["/dev/animate-in"] });
        await writeDevFixtures(dir, ["a11y-fixtures"]);
      },
      { totalViolations: 0, byImpact: {}, skipped: [SKIPPED_ANIMATE] },
    );
    expect((result.details as { routes?: unknown }).routes).toEqual({ scanned: 1, total: 1 });
  });

  // The operator, 2026-11-03 (decision 2026-11-03-1933-910-undeclared-absent-fixture-coverage,
  // option 1): an absence the site never wrote down is the `warn` case, which cannot tell
  // "never had it" from "deleted", so it stays in the total and stores as lost coverage.
  // CalTex, Espada and Revogen read exactly this on 11-02 and stored 1/1.
  it("keeps an undeclared absent fixture in the total, so it stores 1 of 2 (#910)", async () => {
    const { result } = await auditSite(
      async (dir) => {
        await writePkg(dir, {});
        await writeDevFixtures(dir, ["a11y-fixtures"]);
      },
      { totalViolations: 0, byImpact: {}, skipped: [SKIPPED_ANIMATE] },
    );
    expect(result.status).toBe("warn");
    expect((result.details as { routes?: unknown }).routes).toEqual({ scanned: 1, total: 2 });
  });

  it("puts the skip list it counted from on details, [] when the artifact has none (#910)", async () => {
    const { result } = await auditSite(
      async (dir) => {
        await writePkg(dir, {});
        await writeDevFixtures(dir, ["a11y-fixtures", "animate-in"]);
      },
      { totalViolations: 0, byImpact: {} },
    );
    expect((result.details as { skipped?: unknown }).skipped).toEqual([]);
    const skipping = await auditSite(
      async (dir) => {
        await writePkg(dir, {});
        await writeDevFixtures(dir, ["a11y-fixtures"]);
      },
      { totalViolations: 0, byImpact: {}, skipped: [SKIPPED_ANIMATE] },
    );
    expect((skipping.result.details as { skipped?: unknown }).skipped).toEqual([SKIPPED_ANIMATE]);
  });

  it("a run that skipped nothing reads every route scanned (#910)", async () => {
    const { result } = await auditSite(
      async (dir) => {
        await writePkg(dir, {});
        await writeDevFixtures(dir, ["a11y-fixtures", "animate-in"]);
      },
      { totalViolations: 0, byImpact: {}, skipped: [] },
    );
    expect((result.details as { routes?: unknown }).routes).toEqual({ scanned: 2, total: 2 });
  });

  // ...and a site that has written the absence down gets its clean pass back.
  it("passes when the site declares the fixture absent on purpose", async () => {
    const { result } = await auditSite(
      async (dir) => {
        await writePkg(dir, { absentFixtures: ["/dev/animate-in"] });
        await writeDevFixtures(dir, ["a11y-fixtures"]);
      },
      { totalViolations: 0, byImpact: {}, skipped: [SKIPPED_ANIMATE] },
    );
    expect(result.status).toBe("pass");
    // Declared or not, the skip is still named. A pass must not become silent.
    expect(result.summary).toContain("1 of 2 routes");
    expect(result.summary).toContain("animate-in demo");
  });

  // A declaration is not tolerance. A declared fixture that IS in the tree is
  // scanned exactly as before, so a stale entry cannot silence a real route.
  it("a declaration does not excuse a fixture that is present", async () => {
    const { pages, result } = await auditSite(async (dir) => {
      await writePkg(dir, { absentFixtures: ["/dev/animate-in"] });
      await writeDevFixtures(dir, ["a11y-fixtures", "animate-in"]);
    });
    expect(pages.some((p) => p.sourceAbsent === true)).toBe(false);
    expect(result.status).toBe("pass");
  });

  it("never marks a route the site opted in through package.json", async () => {
    const { pages } = await auditSite(async (dir) => {
      await writePkg(dir, { a11yRoutes: ["/", "/about"] });
      await writeDevFixtures(dir, ["a11y-fixtures", "animate-in"]);
    });
    expect(
      pages.filter((p) => !p.path.startsWith("/dev/")).map((p) => p.sourceAbsent === true),
    ).toEqual([false, false]);
  });

  it("marks nothing when the site has no src/routes tree to read", async () => {
    const { pages } = await auditSite(async (dir) => {
      await writePkg(dir, {});
    });
    expect(pages.some((p) => p.sourceAbsent === true)).toBe(false);
  });

  // The error path that used to fail OPEN. `stat`/`readdir` throw EACCES,
  // EMFILE, ELOOP and EIO as well as ENOENT, and every one of those means "I
  // could not tell" — under the fd pressure of a concurrent fleet sweep this
  // is how a real 404 would have become a skip.
  it("does not conclude absent when a directory below src/routes is unreadable", async () => {
    const { pages, result } = await auditSite(async (dir) => {
      await writePkg(dir, {});
      await writeDevFixtures(dir, ["a11y-fixtures", "animate-in"]);
      await chmod(join(dir, "src", "routes", "dev"), 0o000);
      // Restored below, after the audit has read it — an unreadable directory
      // left in the temp tree is a rude thing to leave on a CI runner.
    });
    await chmod(join(siteDir, "src", "routes", "dev"), 0o755).catch(() => {});
    // Asserted as a full list, not with `.some()`. A fail-open here marks the
    // readiness fixture absent too, which fails the audit fast and leaves NO
    // generated spec — and `[].some(...)` is false, so the loose form of this
    // test passed under exactly the mutation it exists to catch.
    expect(pages.map((p) => [p.path, p.sourceAbsent === true])).toEqual([
      ["/dev/a11y-fixtures", false],
      ["/dev/animate-in", false],
    ]);
    expect(result.status).toBe("pass");
  });

  // macOS folds case and Linux does not. SvelteKit URLs are case-sensitive, so
  // a `Dev/` tree genuinely 404s on both — but a `stat` on a joined path would
  // call it present locally and absent on the runner that gates the merge.
  it("matches entry names exactly, so macOS and the Linux runner agree", async () => {
    const { pages } = await auditSite(async (dir) => {
      await writePkg(dir, {});
      await writeDevFixtures(dir, ["a11y-fixtures"]);
      const wrong = join(dir, "src", "routes", "dev", "Animate-In");
      await mkdir(wrong, { recursive: true });
      await writeFile(join(wrong, "+page.svelte"), "<h1>wrong case</h1>");
    });
    expect(pages.find((p) => p.path === "/dev/animate-in")?.sourceAbsent).toBe(true);
  });

  // A SvelteKit route group is invisible in the URL, so it must be invisible
  // here. Nothing in the fleet wraps /dev in one today; it is handled because
  // the failure it would otherwise cause is silent.
  it("sees a fixture that lives inside a route group", async () => {
    const { pages } = await auditSite(async (dir) => {
      await writePkg(dir, {});
      await writeDevFixtures(dir, ["a11y-fixtures"]);
      await writeDevFixtures(dir, ["animate-in"], ["(marketing)"]);
    });
    expect(pages.some((p) => p.sourceAbsent === true)).toBe(false);
  });

  // The readiness probe cannot be skipped: Playwright treats >=404 as not
  // ready, so a site missing THIS fixture never reaches the spec — it burns
  // the whole webServer budget and dies naming neither route nor reason.
  it.each([
    ["no gateServer", {}],
    ['gateServer "dev"', { gateServer: "dev" }],
  ])(
    "fails fast and names the route when the readiness fixture is absent (%s)",
    async (_label, reddoor) => {
      const { result } = await auditSite(async (dir) => {
        await writePkg(dir, reddoor);
        await writeDevFixtures(dir, ["animate-in"]);
      });
      expect(result.status).toBe("fail");
      expect(result.summary).toContain("/dev/a11y-fixtures");
      expect(result.summary).toContain("readiness probe");
    },
  );

  // #948: only the dev server probes that route. A site whose smoke is on the
  // preview starts no dev server, so the fixture is an ordinary absent one:
  // skipped and warned, never a fail-fast naming a probe that does not run.
  it("does not fail fast on the readiness fixture when no dev server runs", async () => {
    const { pages, result } = await auditSite(async (dir) => {
      await writePkg(dir, { gateServer: "preview" });
      await writeDevFixtures(dir, ["animate-in"]);
    });
    expect(result.summary).not.toContain("readiness probe");
    expect(pages.find((p) => p.path === "/dev/a11y-fixtures")?.sourceAbsent).toBe(true);
  });

  // Declaring it does not buy a way around that.
  it("a declaration cannot excuse the readiness fixture either", async () => {
    const { result } = await auditSite(async (dir) => {
      await writePkg(dir, { absentFixtures: ["/dev/a11y-fixtures"] });
      await writeDevFixtures(dir, ["animate-in"]);
    });
    expect(result.status).toBe("fail");
    expect(result.summary).toContain("/dev/a11y-fixtures");
  });

  // The status and the skip note are computed from two different sources —
  // the filesystem and the run's own artifact — and they can disagree. A path
  // with no directory that still SERVES (a rest route, dev middleware, a
  // `kit.files.routes` override) is scanned normally and records no skip.
  // Downgrading on the filesystem alone produced a `warn` reading "0
  // violations across 2 routes": a warning with nothing in it to act on.
  it("does not warn when the tree says absent but the run scanned the route anyway", async () => {
    const { result } = await auditSite(async (dir) => {
      await writePkg(dir, {});
      await writeDevFixtures(dir, ["a11y-fixtures"]);
    }, CLEAN);
    expect(result.status).toBe("pass");
  });

  // A near-miss declaration used to be silently inert: the site wrote one
  // down, nothing changed, and nothing said why.
  it("accepts a declaration with a missing or trailing slash", async () => {
    for (const declaration of ["/dev/animate-in", "dev/animate-in", "/dev/animate-in/"]) {
      const { result } = await auditSite(
        async (dir) => {
          await writePkg(dir, { absentFixtures: [declaration] });
          await writeDevFixtures(dir, ["a11y-fixtures"]);
        },
        { totalViolations: 0, byImpact: {}, skipped: [SKIPPED_ANIMATE] },
      );
      expect(result.status, `declaration ${JSON.stringify(declaration)}`).toBe("pass");
      // #910: the count reads the same normalised declaration, so it stores complete.
      expect(
        (result.details as { routes?: unknown }).routes,
        `declaration ${JSON.stringify(declaration)}`,
      ).toEqual({ scanned: 1, total: 1 });
    }
  });

  // The readiness fast-fail returns early, and every other exit clears the
  // artifact first. A stale results.json must never read as this run's answer.
  it("clears a stale artifact before failing fast on the readiness fixture", async () => {
    const cwd = await tmpSite();
    await writePkg(cwd, {});
    await writeDevFixtures(cwd, ["animate-in"]);
    await mkdir(join(cwd, ".reddoor-a11y"), { recursive: true });
    await writeFile(
      join(cwd, ".reddoor-a11y", "results.json"),
      JSON.stringify({ totalViolations: 99, byImpact: {} }),
    );
    const result = await a11yAudit({
      site: { path: cwd },
      spawn: captureSpec({ spec: "" }, CLEAN),
    });
    expect(result.status).toBe("fail");
    await expect(readFile(join(cwd, ".reddoor-a11y", "results.json"), "utf-8")).rejects.toThrow();
  });

  it("the generated spec runs the same classifier, not a copy of it", async () => {
    const cwd = await tmpSite();
    await writePkg(cwd, {});
    await writeDevFixtures(cwd, ["a11y-fixtures"]);
    const sink = { spec: "" };
    await a11yAudit({ site: { path: cwd }, spawn: captureSpec(sink, CLEAN) });
    expect(sink.spec).toContain(classifyRouteResponse.toString());
  });
});

/**
 * #900 — with two reasons live, the summary has to pair each route with its
 * own. They are not interchangeable: a placeholder-repo skip clears itself at
 * `/new-site` step 6, an absent fixture is permanent, and a reader handed one
 * flat list will attach the first reason to every route.
 */
describe("audits/a11y — describeSkipped pairs routes with reasons once reasons differ", () => {
  const skip = (route: string, reason: string) => ({ route, path: route, status: 404, reason });
  const PLACEHOLDER = "placeholder Prismic repo";
  const ABSENT = "fixture not in this site's source";

  // The compact form survives exactly where it cannot mislead.
  it("keeps the compact form while every skip shares one reason", () => {
    expect(describeSkipped([skip("/", PLACEHOLDER), skip("/about", PLACEHOLDER)])).toBe(
      `2 skipped: /, /about — ${PLACEHOLDER}`,
    );
  });

  it("pairs each route with its own reason once they differ", () => {
    expect(describeSkipped([skip("/", PLACEHOLDER), skip("animate-in demo", ABSENT)])).toBe(
      `2 skipped: / (${PLACEHOLDER}), animate-in demo (${ABSENT})`,
    );
  });

  // The regression this test used to lock in: it asserted the count and the
  // first reason, and said nothing about the second — so a reason carried only
  // by a skip past the cap could vanish and the suite stayed green. The
  // compact branch computes reasons over ALL skips; the paired branch must not
  // do less.
  it("keeps every reason when the paired list is capped", () => {
    const many = [
      skip("/", PLACEHOLDER),
      skip("/a", PLACEHOLDER),
      skip("/b", PLACEHOLDER),
      skip("/c", PLACEHOLDER),
      skip("animate-in demo", ABSENT),
    ];
    const line = describeSkipped(many);
    expect(line.startsWith("5 skipped: ")).toBe(true);
    expect(line).toContain("+1 more");
    expect(line).toContain(`/ (${PLACEHOLDER})`);
    // The whole point: the capped skip's reason survives.
    expect(line).toContain(ABSENT);
  });
});

/**
 * #888 — contrast that was never measured, reported as clean.
 *
 * The mechanism has been got wrong twice, in opposite directions, so it is
 * written here as MEASURED against axe-core 4.13.0 in Chromium
 * (`scripts/probe-axe-contrast.mjs` re-runs every row). An unparseable colour
 * — Tailwind 4.3's `oklch(… 0 none)` neutrals, which Chrome renders fine —
 * reaches axe in two shapes, depending on where it sits under the text:
 *
 *   the colour is the first opaque background   -> per node, incomplete,
 *     band on one element : passes=1 incomplete=1   messageKey "colorParse";
 *     same colour on body : passes=0 incomplete=2   the rule runs on elsewhere
 *
 *   the colour sits BENEATH an opaque background -> the rule THROWS for that
 *     white card / CTA inside the coloured band     document: one node with an
 *     (the starter's Hero)                          `error-occurred` check,
 *                                                   0 passes in that document
 *
 * The issue described only the second; the correction posted on it (and this
 * block's previous header) described only the first and called the second
 * impossible. Both occur. The first is `contrast-unmeasured`; the second is
 * `rule-errored`, one per crash node, attributed by the frame it is in.
 *
 * `colorParse` is the right per-node signal because it means the browser
 * understood the colour and axe did not: an instrument failure. The rule's
 * OTHER messageKeys (bgImage, bgGradient, imgNode, elmPartiallyObscured) are
 * properties of the page, where "axe cannot be sure" is the honest answer, and
 * a page with no text makes the rule inapplicable. Neither is a defect, and an
 * earlier cut that keyed on "color-contrast missing from passes" flagged both.
 *
 * These tests hold the audit's handling of the artifact and the pure pieces the
 * spec injects. What axe actually returns is held in a real browser by
 * a11y-live-spec.test.ts ("contrast that was never measured, run for real").
 */
describe("audits/a11y — contrast that was never measured (#888)", () => {
  const writePkg = (dir: string, reddoor: unknown) =>
    writeFile(join(dir, "package.json"), JSON.stringify({ name: "site", reddoor }));

  async function writeDevFixtures(dir: string, names: string[]): Promise<void> {
    await mkdir(join(dir, "src", "routes"), { recursive: true });
    for (const name of names)
      await mkdir(join(dir, "src", "routes", "dev", name), { recursive: true });
  }

  function fakeSpawn(artifact: A11yArtifact, sink?: { spec: string }): SpawnFn {
    return async (_cmd, args, opts) => {
      if (sink) sink.spec = await readFile(args[args.length - 1] as string, "utf-8");
      const out = join(opts?.cwd ?? process.cwd(), ".reddoor-a11y");
      await mkdir(out, { recursive: true });
      await writeFile(join(out, "results.json"), JSON.stringify(artifact), "utf-8");
      return { code: artifact.totalViolations > 0 ? 1 : 0, stdout: "", stderr: "" };
    };
  }

  async function run(artifact: A11yArtifact, sink?: { spec: string }) {
    const cwd = await tmpSite();
    await writePkg(cwd, {});
    await writeDevFixtures(cwd, ["a11y-fixtures", "animate-in"]);
    return a11yAudit({ site: { path: cwd }, spawn: fakeSpawn(artifact, sink) });
  }

  // PASS CONTROL: a genuinely clean run must still read `pass`, or every FAIL
  // below is meaningless.
  it("passes a run that measured contrast and found nothing", async () => {
    const r = await run({
      totalViolations: 0,
      byImpact: {},
      measured: [
        { route: "a11y fixtures", ruleNodes: { "color-contrast": 61, region: 3 } },
        { route: "animate-in demo", ruleNodes: { "color-contrast": 12 } },
      ],
    });
    expect(r.status).toBe("pass");
  });

  // The real defect: a violation the exit code can see, naming how many
  // elements went unmeasured and how to fix it.
  it("fails on unparseable-colour nodes and says how many and what to do", async () => {
    const r = await run({
      totalViolations: 1,
      byImpact: { serious: 1 },
      violations: [
        {
          id: "contrast-unmeasured",
          impact: "serious",
          route: "a11y fixtures",
          help: '7 element(s) on a colour axe cannot parse (oklch(0.205 0 none)), so contrast was never measured there — write 0 for "none" in the oklch() token (browsers already render none as 0, so nothing on screen changes)',
        },
      ],
      measured: [{ route: "a11y fixtures", ruleNodes: { "color-contrast": 54 } }],
    });
    expect(r.status).toBe("fail");
    expect(r.summary).toContain("contrast-unmeasured");
    expect(r.summary).toContain("7 element(s)");
    // The remedy has to travel with the finding, or it is just an alarm.
    expect(r.summary).toContain('write 0 for "none" in the oklch() token');
  });

  // #916 review (N23): rule-errored is serious whatever axe rates the crashed
  // rule. A crash means the rule measured nothing there, and "normalising" it
  // to the rule's own impact would turn a crashed moderate rule into a warn.
  // Every live crash fixture crashes a serious rule, so this runs the spec's
  // own crash loop, lifted verbatim from the generated text, on crashes of
  // rules axe itself rates moderate and minor.
  it("files every crash as serious, including a crash of a rule axe rates moderate or minor", async () => {
    const fromAxePlaywright = createRequire(
      createRequire(import.meta.url).resolve("@axe-core/playwright"),
    );
    const axe = fromAxePlaywright("axe-core") as {
      _audit: { rules: Array<{ id: string; impact?: string }> };
    };
    const impactOf = (id: string) => axe._audit.rules.find((r) => r.id === id)?.impact;
    // Not vacuous: axe really rates these below serious.
    expect([impactOf("meta-viewport"), impactOf("aria-deprecated-role")]).toEqual([
      "moderate",
      "minor",
    ]);

    const sink = { spec: "" };
    await run({ totalViolations: 0, byImpact: {} }, sink);
    const loop = /\n( +)for \(const crash of results\.crashes\) \{\n[\s\S]*?\n\1\}\n/.exec(
      sink.spec,
    );
    if (!loop) throw new Error("generated spec has no crash loop");
    const runLoop = new Function(
      "results",
      "derived",
      "violations",
      "name",
      "ruleErroredHelp",
      "unparseableColourRemedy",
      loop[0],
    );
    const crashNode = (target: string[], impact: string) => ({
      html: "<x>",
      target,
      any: [],
      all: [],
      none: [{ id: "error-occurred", data: { message: "boom" } }],
      impact,
    });
    const derived: Array<{ id: string; impact: string }> = [];
    const violations: Array<{ id: string; impact: string }> = [];
    runLoop(
      {
        crashes: [
          { rule: "meta-viewport", message: "boom", nodes: [crashNode(["meta"], "moderate")] },
          { rule: "aria-deprecated-role", message: "boom", nodes: [crashNode(["#x"], "minor")] },
          { rule: "meta-viewport", message: "boom", nodes: [] },
        ],
      },
      derived,
      violations,
      "/r",
      ruleErroredHelp,
      unparseableColourRemedy,
    );
    expect(derived.map((f) => [f.id, f.impact])).toEqual([
      ["rule-errored", "serious"],
      ["rule-errored", "serious"],
    ]);
    expect(violations.map((f) => [f.id, f.impact])).toEqual([["rule-errored", "serious"]]);
  });

  // #916 review: two rules that threw on one route are two findings. They
  // used to fold into "rule-errored ×2" under the first rule's message.
  it("names each rule that threw on a route, and folds only identical crashes", () => {
    const errored = (rule: string, said = "boom") => ({
      id: "rule-errored",
      impact: "serious" as const,
      route: "/two-crashes",
      help: `axe could not run "${rule}": ${said} Skipping ${rule} rule.`,
    });
    expect(
      describeViolations([
        errored("color-contrast"),
        errored("document-title"),
        errored("document-title"),
      ]),
    ).toBe(
      'rule-errored on /two-crashes (axe could not run "color-contrast": boom Skipping color-contrast rule.), ' +
        'rule-errored ×2 on /two-crashes (axe could not run "document-title": boom Skipping document-title rule.)',
    );
    // The SAME rule with different messages (the site's page and its own
    // booking frame crashing on two different tokens) stays two entries, so
    // the summary names both colours, not just the first (#916 review, N09).
    expect(
      describeViolations([
        errored("color-contrast", 'Unable to parse color "oklch(0.205 0 none)"'),
        errored("color-contrast", 'Unable to parse color "oklch(0.97 0 none)"'),
      ]),
    ).toBe(
      'rule-errored on /two-crashes (axe could not run "color-contrast": Unable to parse color "oklch(0.205 0 none)" Skipping color-contrast rule.), ' +
        'rule-errored on /two-crashes (axe could not run "color-contrast": Unable to parse color "oklch(0.97 0 none)" Skipping color-contrast rule.)',
    );
  });

  // The shape #888 actually reported: the whole rule thrown for the page.
  it("fails on a rule that genuinely threw, naming the rule and axe's message", async () => {
    const r = await run({
      totalViolations: 1,
      byImpact: { serious: 1 },
      violations: [
        {
          id: "rule-errored",
          impact: "serious",
          route: "a11y fixtures",
          help: 'axe could not run "color-contrast": boom',
        },
      ],
    });
    expect(r.status).toBe("fail");
    expect(r.summary).toContain("rule-errored");
    expect(r.summary).toContain("boom");
  });

  // The regression the previous cut shipped: a page whose text sits on a
  // gradient yields color-contrast with ZERO passes, and a page with no text
  // makes the rule inapplicable. Both are healthy. Neither may be reported.
  it("says nothing about a page whose contrast is merely uncertain", async () => {
    for (const measured of [
      [{ route: "a11y fixtures", ruleNodes: { region: 2 } }],
      [{ route: "a11y fixtures", ruleNodes: {} }],
    ]) {
      const r = await run({ totalViolations: 0, byImpact: {}, measured });
      expect(r.status).toBe("pass");
      expect(r.summary).not.toContain("unmeasured");
    }
  });

  // The spec must collect the signal the tests above assume, or they describe
  // a shape nothing produces — which is exactly how the previous cut passed.
  it("the generated spec keys on colorParse, and reads crashes from axe's raw report", async () => {
    const sink = { spec: "" };
    await run({ totalViolations: 0, byImpact: {} }, sink);
    expect(sink.spec).toContain("colorParse");
    expect(sink.spec).toContain("contrast-unmeasured");
    expect(sink.spec).toContain("ruleNodes");
    // The raw report, read by the injected function, and every crash it finds.
    expect(sink.spec).toContain('reporter: "raw"');
    expect(sink.spec).toContain(`const readAxeResults = ${readAxeResults.toString()};`);
    expect(sink.spec).toContain("for (const crash of results.crashes)");
  });

  // Where the detection sits is load-bearing, and only a live run or this can
  // see it. `results` is declared inside the axe loop's try block, and a
  // textual merge of this PR over #950 put the detection AFTER that block's
  // finally: every unit test here stayed green and tsc passed (the spec is a
  // string), while every real audit died on `results is not defined` and
  // reported "no results written". It must read `results` inside the try, and
  // be counted and filtered by the same cross-origin frame split as axe's own
  // violations (#100).
  it("reads axe's results inside the route's try, and splits its findings like axe's own", async () => {
    const sink = { spec: "" };
    await run({ totalViolations: 0, byImpact: {} }, sink);
    const spec = sink.spec;
    const analyze = spec.indexOf(".analyze(),");
    const detect = spec.indexOf("const unparseable = unparseableContrastNodes(results);");
    const errored = spec.indexOf("ruleErroredHelp(crash.rule");
    const split = spec.indexOf("splitCrossOriginFrameNodes(candidates, foreignPaths)");
    const measured = spec.indexOf("measured.push(");
    const loopFinally = spec.indexOf("} finally {", analyze);
    for (const at of [analyze, detect, errored, split, measured, loopFinally]) {
      expect(at).toBeGreaterThan(-1);
    }
    expect(analyze).toBeLessThan(detect);
    expect(detect).toBeLessThan(split);
    expect(errored).toBeLessThan(split);
    // #2322: text the same colour as its ground is read in the same place.
    const equal = spec.indexOf("for (const n of equalContrastNodes(results))");
    expect(equal).toBeGreaterThan(analyze);
    expect(equal).toBeLessThan(split);
    expect(spec).toContain(
      'derived.push({ id: "contrast-equal", impact: "serious", nodes: equal });',
    );
    // Each 1:1 node is confirmed by pixels before the finding is made (#2322,
    // the operator's pick of 12-03), and only a visible verdict drops it.
    const pixels = spec.indexOf("await screenEqualNode(page, n.target, {");
    expect(pixels).toBeGreaterThan(equal);
    expect(pixels).toBeLessThan(split);
    expect(spec).toContain(
      'if (verdict === "drawn" || verdict === "unsettled" || verdict === "overflow") {',
    );
    expect(spec).toContain("const screenEqualNode = async function screenEqualNode(");
    expect(spec).toContain("const samePixels = function samePixels(");
    expect(spec).toContain("const EQUAL_PIXEL_TOLERANCE = 2;");
    expect(spec).toContain('import { inflateSync } from "node:zlib";');
    expect(spec).not.toContain("hasTransparentFill");
    expect(split).toBeLessThan(measured);
    expect(measured).toBeLessThan(loopFinally);
    // The derived findings join axe's violations BEFORE the frame paths are
    // walked, so a node inside a third party's frame is dropped and counted.
    expect(spec).toContain("const candidates = [...results.violations, ...derived];");
    expect(spec).toMatch(/for \(const v of candidates\) \{\s+for \(const n of v\.nodes\)/);
  });
});

/**
 * The pure pieces #888's detection is built from, fed the shapes a real axe
 * run returns (see the probe and the live spec test for where each was
 * measured). The live test proves axe produces them; these hold the edges.
 */
const REMEDY =
  'write 0 for "none" in the oklch() token (browsers already render none as 0, so nothing on screen changes)';

describe("audits/a11y — the #888 detection's pure pieces", () => {
  const colorParseCheck = (colour: string) => ({
    id: "color-contrast",
    data: { messageKey: "colorParse", colorParse: colour },
  });
  const keyed = (messageKey: string) => ({ id: "color-contrast", data: { messageKey } });

  it("returns only the color-contrast nodes axe could not parse a colour for", () => {
    const band = { target: ["#band"], any: [colorParseCheck("oklch(0.205 0 none)")] };
    const gradient = { target: ["#gradient"], any: [keyed("bgGradient")] };
    const image = { target: ["#hero"], any: [keyed("imgNode")] };
    const short = { target: ["#x"], any: [keyed("shortTextContent")] };
    const found = unparseableContrastNodes({
      incomplete: [
        { id: "color-contrast", nodes: [band, gradient, image, short] },
        // Another rule's node carrying the same key must not be counted.
        { id: "link-in-text-block", nodes: [{ target: ["#l"], any: [keyed("colorParse")] }] },
      ],
    });
    expect(found).toEqual([band]);
  });

  it("finds the key in any of axe's three check lists, and tolerates null data", () => {
    const inAll = { target: ["#a"], all: [colorParseCheck("oklch(0.5 0 none)")] };
    const inNone = { target: ["#b"], none: [colorParseCheck("oklch(0.5 0 none)")] };
    const noData = { target: ["#c"], any: [{ id: "color-contrast", data: null }, null] };
    expect(
      unparseableContrastNodes({
        incomplete: [{ id: "color-contrast", nodes: [inAll, inNone, noData] }],
      }),
    ).toEqual([inAll, inNone]);
  });

  it("returns nothing when the rule is not incomplete at all", () => {
    expect(unparseableContrastNodes({})).toEqual([]);
    expect(unparseableContrastNodes({ incomplete: [] })).toEqual([]);
    expect(unparseableContrastNodes({ incomplete: [{ id: "color-contrast" }] })).toEqual([]);
  });

  // #916 review (M5): every one of the rule's OTHER incomplete reasons, read
  // from axe's own message table, so a key axe adds is covered the day it
  // ships. Each is a property of the page, and none may be reported.
  it("reports none of color-contrast's other incomplete reasons, as axe itself lists them", () => {
    const fromAxePlaywright = createRequire(
      createRequire(import.meta.url).resolve("@axe-core/playwright"),
    );
    const axe = fromAxePlaywright("axe-core") as {
      _audit: { data: { checks: Record<string, { messages: { incomplete: object } }> } };
    };
    const keys = Object.keys(axe._audit.data.checks["color-contrast"]?.messages.incomplete ?? {});
    // Not vacuous: the one key that IS reported is in axe's table, beside a dozen others.
    expect(keys).toContain("colorParse");
    const others = keys.filter((k) => k !== "colorParse" && k !== "default");
    expect(others.length).toBeGreaterThanOrEqual(10);
    const nodes = others.map((k) => ({ target: [`#${k}`], any: [keyed(k)] }));
    expect(unparseableContrastNodes({ incomplete: [{ id: "color-contrast", nodes }] })).toEqual([]);
  });

  it("names the count, up to two colours axe rejected, and the remedy for the first", () => {
    const node = (colour: string) => ({ any: [colorParseCheck(colour)] });
    expect(
      contrastUnmeasuredHelp(
        [node("oklch(0.205 0 none)"), node("oklch(0.205 0 none)")],
        unparseableColourRemedy,
      ),
    ).toBe(
      `2 element(s) on a colour axe cannot parse (oklch(0.205 0 none)), so contrast was never measured there — ${REMEDY}`,
    );
    expect(
      contrastUnmeasuredHelp(
        [node("oklch(0.205 0 none)"), node("oklch(0.97 0 none)"), node("oklch(0.556 0 none)")],
        unparseableColourRemedy,
      ),
    ).toContain("(oklch(0.205 0 none), oklch(0.97 0 none), +1 more)");
    // The remedy names the colour's own function, not always oklch().
    expect(contrastUnmeasuredHelp([node("hsl(none 0% 50%)")], unparseableColourRemedy)).toContain(
      'write 0 for "none" in the hsl() token',
    );
    // No colour string recorded: still a count and a remedy, no empty "()".
    expect(contrastUnmeasuredHelp([{ any: [keyed("colorParse")] }], unparseableColourRemedy)).toBe(
      "1 element(s) on a colour axe cannot parse, so contrast was never measured there — give the colour token a value axe-core can parse",
    );
  });

  it("gives a thrown rule axe's own message, and the colour's remedy only when a colour caused it", () => {
    expect(
      ruleErroredHelp(
        "color-contrast",
        'Unable to parse color "oklch(0.205 0 none)" Skipping color-contrast rule.',
        unparseableColourRemedy,
      ),
    ).toBe(
      `axe could not run "color-contrast": Unable to parse color "oklch(0.205 0 none)" Skipping color-contrast rule. — ${REMEDY}`,
    );
    expect(
      ruleErroredHelp(
        "link-in-text-block",
        'Unable to parse color "lab(50% none 0)" Skipping link-in-text-block rule.',
        unparseableColourRemedy,
      ),
    ).toContain('— write 0 for "none" in the lab() token');
    expect(ruleErroredHelp("region", "boom Skipping region rule.", unparseableColourRemedy)).toBe(
      'axe could not run "region": boom Skipping region rule.',
    );
    expect(ruleErroredHelp("region", undefined, unparseableColourRemedy)).toBe(
      'axe could not run "region": no message from axe',
    );
  });

  // #916 review NIT: the remedy used to say "give the oklch() token an explicit
  // hue" for every colour. It follows the colour's own function now.
  it("words the remedy for the colour function it was given", () => {
    expect(unparseableColourRemedy("oklch(0.205 0 none)")).toBe(REMEDY);
    expect(unparseableColourRemedy("LCH(50% 0 none)")).toContain("in the lch() token");
    expect(unparseableColourRemedy("color(display-p3 none 0 0)")).toContain(
      'write 0 for "none" in the color() token',
    );
    expect(unparseableColourRemedy("light-dark(red, blue)")).toBe(
      "give the light-dark() token a value axe-core can parse",
    );
    expect(unparseableColourRemedy(undefined)).toBe(
      "give the colour token a value axe-core can parse",
    );
  });

  const TAILWIND_BLACK_REMEDY =
    "this is most likely Tailwind's black/<alpha> (color-mix(in oklab, #000 N%, transparent)) folded by" +
    " lightningcss, which writes black's a and b as none, so the token is not in the source; define black as" +
    " oklab(0 0 0) where the theme or tailwind.config sets it (renders identically)";
  it("names Tailwind's black/<alpha> and its fix for the oklab(0 none none) shape lightningcss folds it to (P1-31)", () => {
    for (const colour of [
      "oklab(0 none none / 0.1)",
      "oklab(0% none none/.5)",
      "oklab(0 none none)",
      "OKLAB( 0.0 none none / 0.25 )",
    ]) {
      expect(unparseableColourRemedy(colour)).toBe(TAILWIND_BLACK_REMEDY);
    }
    expect(
      contrastUnmeasuredHelp(
        [{ any: [colorParseCheck("oklab(0 none none / 0.1)")] }],
        unparseableColourRemedy,
      ),
    ).toBe(
      "1 element(s) on a colour axe cannot parse (oklab(0 none none / 0.1)), so contrast was never" +
        ` measured there — ${TAILWIND_BLACK_REMEDY}`,
    );
    expect(unparseableColourRemedy("oklab(0.5 none none / 0.1)")).toBe(
      'write 0 for "none" in the oklab() token (browsers already render none as 0, so nothing on screen changes)',
    );
    expect(unparseableColourRemedy("oklab(0 none 0 / 0.1)")).toContain('write 0 for "none"');
    expect(unparseableColourRemedy("oklab(0.05 none none)")).toContain('write 0 for "none"');
    expect(unparseableColourRemedy("oklch(0 0 none)")).toContain('write 0 for "none"');
    expect(unparseableColourRemedy("xoklab(0 none none)")).toContain('write 0 for "none"');
    expect(unparseableColourRemedy("oklab(0 none none) x")).toContain('write 0 for "none"');
    const revived = new Function(
      `return (${unparseableColourRemedy.toString()})`,
    )() as typeof unparseableColourRemedy;
    expect(revived("oklab(0 none none / 0.5)")).toBe(TAILWIND_BLACK_REMEDY);
  });

  // Injected with toString(), so it must not lean on anything outside itself.
  it("each piece survives serialization into the spec", () => {
    for (const fn of [
      unparseableContrastNodes,
      contrastUnmeasuredHelp,
      ruleErroredHelp,
      unparseableColourRemedy,
      readAxeResults,
    ]) {
      const revived = new Function(`return (${fn.toString()});`)() as typeof fn;
      expect(typeof revived).toBe("function");
    }
    const revivedDetect = new Function(
      `return (${unparseableContrastNodes.toString()});`,
    )() as typeof unparseableContrastNodes;
    const band = { any: [colorParseCheck("oklch(0.205 0 none)")] };
    expect(revivedDetect({ incomplete: [{ id: "color-contrast", nodes: [band] }] })).toEqual([
      band,
    ]);
    const revivedHelp = new Function(
      `return (${ruleErroredHelp.toString()});`,
    )() as typeof ruleErroredHelp;
    const revivedRemedy = new Function(
      `return (${unparseableColourRemedy.toString()});`,
    )() as typeof unparseableColourRemedy;
    expect(
      revivedHelp("color-contrast", 'Unable to parse color "oklch(0.2 0 none)"', revivedRemedy),
    ).toContain('write 0 for "none"');
    const revivedRead = new Function(
      `return (${readAxeResults.toString()});`,
    )() as typeof readAxeResults;
    expect(
      revivedRead([{ id: "r", passes: [{ node: { selector: ["#a"], source: "<a>" } }] }]).passes,
    ).toHaveLength(1);
  });
});

/**
 * #916 review: axe merges each rule's results across frames, and when the rule
 * threw in ANY frame its default (v1) report keeps only the incomplete group.
 * A color-contrast crash inside a third party's embed erased the site's own
 * contrast violations and passes. The audit reads the raw report instead;
 * these hold how it is read. The shapes are the raw reporter's, as axe-core
 * 4.13.0 returns them (a node is `{ node: { selector, source }, any, all,
 * none }`); a11y-live-spec.test.ts holds that a real run produces them.
 */
describe("audits/a11y — axe's raw report, read without losing a thrown rule's results", () => {
  const crashCheck = (message: string) => ({
    id: "error-occurred",
    data: { message, stack: "Error: …" },
  });
  const rawNode = (selector: string[], extra: Record<string, unknown> = {}) => ({
    node: { selector, source: `<p id="${selector.at(-1)}">`, nodeIndexes: [1] },
    any: [],
    all: [],
    none: [],
    impact: "serious",
    ...extra,
  });

  it("keeps a thrown rule's violations and passes, and sets each crash apart with its frame", () => {
    const reading = readAxeResults([
      {
        id: "color-contrast",
        impact: "serious",
        help: "Elements must meet minimum color contrast ratio thresholds",
        helpUrl: "https://dequeuniversity.com/rules/axe/4.13/color-contrast",
        error: { message: "Unable to parse color … Skipping color-contrast rule." },
        violations: [rawNode(["#site-faint"])],
        passes: [rawNode(["h1"]), rawNode(["#site-plain"])],
        incomplete: [
          rawNode(["#site-gradient"], {
            any: [{ id: "color-contrast", data: { messageKey: "bgGradient" } }],
          }),
          rawNode(["#xo-crash", "a"], {
            none: [
              crashCheck(
                'Unable to parse color "oklch(0.205 0 none)" Skipping color-contrast rule.',
              ),
            ],
          }),
        ],
      },
    ]);
    expect(reading.violations.map((r) => [r.id, r.nodes.map((n) => n.target)])).toEqual([
      ["color-contrast", [["#site-faint"]]],
    ]);
    expect(reading.violations[0]).toMatchObject({
      impact: "serious",
      help: "Elements must meet minimum color contrast ratio thresholds",
      helpUrl: "https://dequeuniversity.com/rules/axe/4.13/color-contrast",
    });
    expect(reading.violations[0]?.nodes[0]?.html).toBe('<p id="#site-faint">');
    expect(reading.passes[0]?.nodes.map((n) => n.target)).toEqual([["h1"], ["#site-plain"]]);
    // The gradient node stays an ordinary incomplete node, NOT part of the crash.
    expect(reading.incomplete[0]?.nodes.map((n) => n.target)).toEqual([["#site-gradient"]]);
    expect(reading.crashes).toEqual([
      {
        rule: "color-contrast",
        helpUrl: "https://dequeuniversity.com/rules/axe/4.13/color-contrast",
        message: 'Unable to parse color "oklch(0.205 0 none)" Skipping color-contrast rule.',
        nodes: [expect.objectContaining({ target: ["#xo-crash", "a"] })],
      },
    ]);
  });

  it("reports one crash per crash node, so each frame's crash is attributed on its own", () => {
    const reading = readAxeResults([
      {
        id: "color-contrast",
        error: { message: "first" },
        incomplete: [
          rawNode(["a.cta"], { none: [crashCheck("site threw")] }),
          rawNode(["#xo-crash", "a"], { none: [crashCheck("frame threw")] }),
        ],
      },
    ]);
    expect(reading.crashes.map((c) => [c.message, c.nodes[0]?.target])).toEqual([
      ["site threw", ["a.cta"]],
      ["frame threw", ["#xo-crash", "a"]],
    ]);
    expect(reading.incomplete).toEqual([]);
  });

  // "Cannot tell" is the site's: an error with no node to attribute fails.
  it("keeps a rule's error as a crash with no node when axe filed none", () => {
    expect(
      readAxeResults([{ id: "document-title", error: { message: "boom" }, incomplete: [] }])
        .crashes,
    ).toEqual([{ rule: "document-title", helpUrl: undefined, message: "boom", nodes: [] }]);
  });

  // #916 review: fail closed. An empty reading is a clean page that measured
  // nothing; the v1 report (an object) is what arrives if a later .options()
  // drops `reporter: "raw"`, and it must not read as a pass.
  it("reads anything that is not axe's raw array as one crash with no node, never a clean page", () => {
    const noReport = {
      violations: [],
      passes: [],
      incomplete: [],
      crashes: [{ rule: "axe", message: "axe returned no raw report", nodes: [] }],
    };
    expect(readAxeResults(undefined)).toEqual(noReport);
    expect(
      readAxeResults({
        violations: [{ id: "image-alt", nodes: [{ target: ["img"] }] }],
        passes: [],
        incomplete: [],
      }),
    ).toEqual(noReport);
    // A node-less crash is the site's, so the spec fails it as rule-errored.
    expect(ruleErroredHelp("axe", "axe returned no raw report", unparseableColourRemedy)).toBe(
      'axe could not run "axe": axe returned no raw report',
    );
  });
});

/** The spec a default site gets, captured as text. */
async function specOf(): Promise<string> {
  const cwd = await tmpSite();
  const sink = { spec: "" };
  await a11yAudit({
    site: { path: cwd },
    spawn: async (_cmd, args, opts) => {
      sink.spec = await readFile(args[args.length - 1] as string, "utf-8");
      const out = join(opts?.cwd ?? process.cwd(), ".reddoor-a11y");
      await mkdir(out, { recursive: true });
      await writeFile(
        join(out, "results.json"),
        JSON.stringify({ totalViolations: 0, byImpact: {} }),
      );
      return { code: 0, stdout: "", stderr: "" };
    },
  });
  return sink.spec;
}

/**
 * #100. a11y-live-spec.test.ts runs the generated spec in Chromium against ONE
 * fixture page and shows that the reveals planted there — plain, rootMargin,
 * Web Animations, a delayed two-stage intro, a page that grows, a bar that
 * depends on the scroll offset — are measured as a reader sees them. That is
 * evidence about those shapes, not about every reveal a site can write. This
 * pins where the call sits in the spec, which a browser run alone would not
 * name if it went wrong.
 */
describe("audits/a11y — the page is scrolled through before axe runs (#100)", () => {
  it("the generated spec runs the exported function, not a copy of it", async () => {
    expect(await specOf()).toContain(`const revealBelowFold = ${revealBelowFold.toString()};`);
  });

  it("scrolls after the transition-snapping sheet and before axe, on every scanned route", async () => {
    const spec = await specOf();
    const loopAt = spec.indexOf("for (const { path, name, placeholder404Ok, sourceAbsent");
    const snapAt = spec.indexOf("await page.evaluate(freezeMotion);", loopAt);
    const revealAt = spec.indexOf("await page.evaluate(revealBelowFold);", loopAt);
    const axeAt = spec.indexOf("new AxeBuilder({ page })", loopAt);
    expect(loopAt).toBeGreaterThan(-1);
    expect(snapAt).toBeGreaterThan(loopAt);
    // After the sheet, so each reveal snaps to its final state as it fires.
    expect(revealAt).toBeGreaterThan(snapAt);
    expect(axeAt).toBeGreaterThan(revealAt);
    // Once, in the axe loop — not in the hydration smoke, which runs no axe.
    expect(spec.split("page.evaluate(revealBelowFold)").length - 1).toBe(1);
  });
});

/**
 * #52. a11y-live-spec.test.ts shows that, on its fixture page with a CSP of
 * roalson-interests' shape, the generated spec's axe run posts no connect-src
 * report while a canary report does arrive. This pins the option and its
 * position in the chain.
 */
describe("audits/a11y — axe runs without its CSSOM preload (#52)", () => {
  const axeChain = (spec: string): string => {
    const start = spec.indexOf("new AxeBuilder({ page })");
    const end = spec.indexOf(".analyze()", start);
    // Not a soft fallback: a chain this cannot find would pass both checks below.
    if (start < 0 || end < 0) throw new Error("generated spec has no AxeBuilder chain");
    return spec.slice(start, end);
  };

  it("the axe config carries preload: false", async () => {
    // With the raw reporter beside it (#916 review); see axe-results.ts.
    expect(axeChain(await specOf())).toContain('.options({ preload: false, reporter: "raw" })');
  });

  // AxeBuilder.options() REPLACES the options object that withTags() writes
  // runOnly into. After withTags(), it would drop the WCAG filter silently.
  // Round-2 review: legacy mode skipped cross-origin frames but also dropped
  // frame-focusable-content, the site's own defect that axe evaluates inside
  // the frame. Default mode audits the frames; the spec drops their nodes
  // afterwards and keeps that rule (held by a11y-live-spec.test.ts).
  it("stays in default mode, so rules that run inside a frame still run", async () => {
    expect(axeChain(await specOf())).not.toContain("setLegacyMode");
  });

  it("sets the options before the tags, so the tag filter survives", async () => {
    const chain = axeChain(await specOf());
    expect(chain.indexOf(".options(")).toBeGreaterThan(-1);
    expect(chain.indexOf(".withTags(")).toBeGreaterThan(chain.indexOf(".options("));
  });

  // The claim the spec's comment makes, as code: turning the preload off costs
  // the gate no violation it could have raised. A rule that reads preloaded
  // assets is harmless here only if these tags never run it, or if it can only
  // ever report `incomplete`. Read against the axe-core that
  // @axe-core/playwright resolves in THIS repo — a site's own install may
  // differ, and a new axe-core that adds a preload rule the gate would run
  // fails here and forces the decision to be made again.
  it("no rule the gate runs needs the preload to raise a violation", async () => {
    type AxeRule = { id: string; tags: string[]; preload?: boolean; reviewOnFail?: boolean };
    const fromAxePlaywright = createRequire(
      createRequire(import.meta.url).resolve("@axe-core/playwright"),
    );
    const axe = fromAxePlaywright("axe-core") as {
      _audit: { rules: AxeRule[]; tagExclude: string[] };
    };
    const tags = JSON.parse(
      axeChain(await specOf()).match(/\.withTags\((\[[^\]]*\])\)/)?.[1] ?? "null",
    ) as string[] | null;
    if (tags === null) throw new Error("generated spec has no withTags([...]) call");

    // axe's own tag matching: run when any tag matches, unless the rule carries
    // a default-excluded tag ("experimental", "deprecated") the gate did not ask for.
    const excluded = axe._audit.tagExclude.filter((t) => !tags.includes(t));
    const runs = (rule: AxeRule) =>
      rule.tags.some((t) => tags.includes(t)) && !rule.tags.some((t) => excluded.includes(t));

    const preloading = axe._audit.rules.filter((r) => r.preload === true);
    // Not vacuous: axe-core 4.13 has two such rules. If this ever reads zero,
    // the property below is being checked over nothing.
    expect(preloading.length).toBeGreaterThan(0);
    expect(preloading.filter((r) => runs(r) && r.reviewOnFail !== true).map((r) => r.id)).toEqual(
      [],
    );
  });
});

/**
 * #100 review: the reveal pass's own report used to be discarded. It is now in
 * the artifact, and a pass that stopped short warns by name.
 */
describe("audits/a11y — the reveal pass is recorded, and an incomplete one warns (#100)", () => {
  const pass = (route: string, over: Partial<RevealRecord> = {}): RevealRecord => ({
    route,
    steps: 12,
    stepPx: 360,
    capped: false,
    scrollHeight: 4000,
    finalScrollY: 0,
    unsettled: 0,
    ...over,
  });
  const clean = [pass("a11y fixtures"), pass("animate-in demo")];

  it("is empty when every pass finished cleanly", () => {
    expect(describeReveals(clean)).toBe("");
    expect(describeReveals([])).toBe("");
  });

  it("names each way a pass can stop short, per route", () => {
    expect(describeReveals([pass("/", { capped: true, steps: 400 })])).toBe(
      "reveal pass incomplete on 1 route: / (stopped at the step cap (400 steps) before the bottom)",
    );
    expect(describeReveals([pass("/a", { unsettled: 2 }), pass("/b", { finalScrollY: 120 })])).toBe(
      "reveal pass incomplete on 2 routes: /a (2 animations still running after 5 s), /b (left at scrollY 120, not the top)",
    );
    expect(describeReveals([pass("/", { unsettled: 1, finalScrollY: 5 })])).toBe(
      "reveal pass incomplete on 1 route: / (1 animation still running after 5 s; left at scrollY 5, not the top)",
    );
  });

  it("warns — not passes — when a pass stopped short, and says where", async () => {
    const cwd = await tmpSite();
    const result = await a11yAudit({
      site: { path: cwd },
      spawn: playwrightSpawn({
        totalViolations: 0,
        byImpact: {},
        reveals: [pass("a11y fixtures", { unsettled: 1 }), pass("animate-in demo")],
      }),
    });
    expect(result.status).toBe("warn");
    expect(result.summary).toContain(
      "reveal pass incomplete on 1 route: a11y fixtures (1 animation still running after 5 s)",
    );
  });

  it("never turns a fail into anything else, and still names the pass", async () => {
    const cwd = await tmpSite();
    const result = await a11yAudit({
      site: { path: cwd },
      spawn: playwrightSpawn(
        {
          totalViolations: 1,
          byImpact: { serious: 1 },
          violations: [{ id: "color-contrast", impact: "serious", route: "a11y fixtures" }],
          reveals: [pass("a11y fixtures", { capped: true, steps: 400 })],
        },
        1,
      ),
    });
    expect(result.status).toBe("fail");
    expect(result.summary).toContain("reveal pass incomplete on 1 route: a11y fixtures");
  });

  it("leaves a clean run's summary byte-for-byte what it was without the field", async () => {
    const withReveals = await a11yAudit({
      site: { path: await tmpSite() },
      spawn: playwrightSpawn({ totalViolations: 0, byImpact: {}, reveals: clean }),
    });
    const without = await a11yAudit({
      site: { path: await tmpSite() },
      spawn: playwrightSpawn({ totalViolations: 0, byImpact: {} }),
    });
    expect(withReveals.status).toBe("pass");
    expect(withReveals.summary).toBe(without.summary);
  });

  it("the generated spec records every scanned route's pass in the artifact", async () => {
    const spec = await specOf();
    expect(spec).toContain("pass = await page.evaluate(revealBelowFold);");
    expect(spec).toContain("reveals.push({ route: name, ...pass });");
    // The artifact write carries it, beside skipped.
    const artifactWrite = spec.slice(spec.indexOf("totalViolations: violations.length"));
    expect(artifactWrite).toMatch(
      /^totalViolations: violations\.length,\s+byImpact,\s+violations,\s+skipped,\s+reveals,/,
    );
  });
});

/**
 * #100 review, rounds 2 and 3: cross-origin frame contents are audited
 * (default mode) and then not counted — but only on positive evidence. The
 * spec walks each nested node's frame path and asks every frame for the URL it
 * actually loaded (a11y-live-spec.test.ts holds that walk against redirects,
 * wrapper frames, shadow roots and a srcdoc facade). What the filter then
 * keeps and drops, as a table — this is the function the spec runs.
 */
describe("audits/a11y — nodes inside cross-origin frames are counted, not failed", () => {
  const XO = "#xo";
  const path = (...frames: unknown[]) => JSON.stringify(frames);
  const v = (id: string, ...targets: unknown[][]) => ({
    id,
    nodes: targets.map((target) => ({ target })),
  });

  it("drops a node only when its whole frame path was found foreign, and keeps everything else", () => {
    const split = splitCrossOriginFrameNodes(
      [
        v("image-alt", [XO, "img"], ["#own", "img"], ["img.top"], ["#own", "iframe", "img"]),
        v("color-contrast", [XO, "p"]),
        v("frame-title", [XO]),
      ],
      [path(XO), path("#own", "iframe")],
    );
    expect(split.kept).toEqual([
      // A same-origin frame's node and a top-document node stay.
      v("image-alt", ["#own", "img"], ["img.top"]),
      // The <iframe> element itself is a top-document node (length 1) and stays.
      v("frame-title", [XO]),
    ]);
    // A violation left with no nodes is gone, and every dropped node is counted.
    expect(split.dropped).toBe(3);
    expect(split.rules).toEqual(["image-alt", "color-contrast"]);
  });

  it("keeps every frame-focusable-content node — the site's defect, seen from inside the frame", () => {
    const split = splitCrossOriginFrameNodes(
      [v("frame-focusable-content", [XO, "html"])],
      [path(XO)],
    );
    expect(split.kept).toEqual([v("frame-focusable-content", [XO, "html"])]);
    expect(split.dropped).toBe(0);
  });

  it("matches a shadow-root frame by its whole selector array", () => {
    const shadow = v("image-alt", [["#host", "iframe"], "img"]);
    expect(splitCrossOriginFrameNodes([shadow], [path(["#host", "iframe"])]).dropped).toBe(1);
    expect(splitCrossOriginFrameNodes([shadow], [path("#host")]).kept).toEqual([shadow]);
  });

  it("calls a document foreign only when it is http(s) on another origin", () => {
    const TOP = "http://localhost:5173";
    expect(isForeignUrl("https://www.youtube.com/embed/x", TOP)).toBe(true);
    expect(isForeignUrl("http://127.0.0.1:5173/x", TOP)).toBe(true);
    expect(isForeignUrl("http://localhost:5173/own", TOP)).toBe(false);
    // A srcdoc facade, a script-filled blank frame, data: and blob: documents
    // hold the site's markup; an unparsable URL is "cannot tell".
    expect(isForeignUrl("about:srcdoc", TOP)).toBe(false);
    expect(isForeignUrl("about:blank", TOP)).toBe(false);
    expect(isForeignUrl("data:text/html,<p>x</p>", TOP)).toBe(false);
    expect(isForeignUrl("blob:http://localhost:5173/abc", TOP)).toBe(false);
    expect(isForeignUrl("not a url", TOP)).toBe(false);
  });

  it("the generated spec runs these exact functions, not copies of them", async () => {
    const spec = await specOf();
    for (const fn of [isForeignUrl, resolveTargetElement, splitCrossOriginFrameNodes]) {
      expect(spec).toContain(`const ${fn.name} = ${fn.toString()};`);
    }
    expect(spec).toContain(
      "frameNodesDropped.push({ route: name, count: split.dropped, rules: split.rules });",
    );
    // The decision is made from the URL each frame actually loaded, by the
    // walker (held below with fake frames).
    expect(spec).toContain("frameOnPathIsForeign(");
  });

  it("names dropped nodes in the summary as information: empty when there are none", () => {
    expect(describeFrameNodesDropped([])).toBe("");
    expect(describeFrameNodesDropped([{ route: "/", count: 0, rules: [] }])).toBe("");
    expect(
      describeFrameNodesDropped([
        { route: "/", count: 2, rules: ["image-alt", "link-name"] },
        { route: "/about", count: 0, rules: [] },
        { route: "/contact", count: 1, rules: ["image-alt"] },
      ]),
    ).toBe(
      "3 violation nodes inside cross-origin frames not counted: / (2: image-alt, link-name), /contact (1: image-alt)",
    );
  });

  it("never changes the status: a clean run with dropped nodes still passes, and says so", async () => {
    const result = await a11yAudit({
      site: { path: await tmpSite() },
      spawn: playwrightSpawn({
        totalViolations: 0,
        byImpact: {},
        frameNodesDropped: [{ route: "a11y fixtures", count: 1, rules: ["image-alt"] }],
      }),
    });
    expect(result.status).toBe("pass");
    expect(result.summary).toContain(
      "; 1 violation node inside cross-origin frames not counted: a11y fixtures (1: image-alt)",
    );
  });
});

/**
 * #100 review, rounds 2 and 3: an error thrown inside a third-party iframe
 * reaches `pageerror` too, and the reveal pass is what loads lazy embeds. An
 * error is the third party's ONLY on positive evidence — a cross-origin
 * frame's own error log recorded it. Where the stack starts is never
 * evidence: a site crashing inside a library it loaded from a CDN has a stack
 * that starts on the CDN, and it is still the site's crash.
 */
describe("audits/a11y — an error is a cross-origin frame's only on that frame's own evidence", () => {
  const TOP = { url: "http://localhost:5173/", foreign: false };
  const EMBED = { url: "https://embed.example.com/widget", foreign: true };
  const err = (message: string) => ({ message, route: "/" });

  it("moves an error a cross-origin frame's log recorded, and names that frame", () => {
    const split = splitThirdPartyErrors(
      [err("embed broke"), err("site broke")],
      [
        { ...TOP, messages: ["site broke"] },
        { ...EMBED, messages: ["embed broke"] },
      ],
    );
    expect(split.site).toEqual([err("site broke")]);
    expect(split.thirdParty).toEqual([{ ...err("embed broke"), frame: EMBED.url }]);
  });

  it("keeps an error no cross-origin frame recorded — whatever its stack says", () => {
    // The library case: the site's own frame logged it (or logged it hidden),
    // no embed did. Nothing in this function reads a stack.
    const split = splitThirdPartyErrors(
      [err("lib.render was given no element")],
      [
        { ...TOP, messages: ["lib.render was given no element"] },
        { ...EMBED, messages: [] },
      ],
    );
    expect(split.site).toEqual([err("lib.render was given no element")]);
    expect(split.thirdParty).toEqual([]);
  });

  it("with the same message on both sides, counts the site's first", () => {
    const split = splitThirdPartyErrors(
      [err("boom"), err("boom"), err("boom")],
      [
        { ...TOP, messages: ["boom", "boom"] },
        { ...EMBED, messages: ["boom", "boom"] },
      ],
    );
    expect(split.site).toHaveLength(2);
    expect(split.thirdParty).toHaveLength(1);
  });

  it("moves nothing when a site frame logged a hidden error, which could be any of them", () => {
    const split = splitThirdPartyErrors(
      [err("embed broke")],
      [
        { ...TOP, messages: [null] },
        { ...EMBED, messages: ["embed broke"] },
      ],
    );
    expect(split.site).toEqual([err("embed broke")]);
    expect(split.thirdParty).toEqual([]);
  });

  it("does not match a cross-origin frame's hidden error to anything", () => {
    const split = splitThirdPartyErrors(
      [err("maps broke")],
      [
        { ...TOP, messages: [] },
        { ...EMBED, messages: [null] },
      ],
    );
    expect(split.site).toEqual([err("maps broke")]);
  });

  it("records the stack's first URL for the reader, reading only `at` lines", () => {
    expect(firstStackUrl("Error: x\n    at http://127.0.0.1:9/lib.js:1:20")).toBe(
      "http://127.0.0.1:9/lib.js:1:20",
    );
    expect(
      firstStackUrl(
        "Error: failed https://cdn.example/x\n    at <anonymous>:1:5\n    at f (http://localhost:5173/app.js:3:1)",
      ),
    ).toBe("http://localhost:5173/app.js:3:1");
    expect(firstStackUrl("Error: x\n    at <anonymous>:1:1")).toBeNull();
    expect(firstStackUrl("")).toBeNull();
  });

  it("the generated spec runs these exact functions, and never classifies by stack", async () => {
    const spec = await specOf();
    for (const fn of [recordFrameErrors, splitThirdPartyErrors, firstStackUrl]) {
      expect(spec).toContain(`const ${fn.name} = ${fn.toString()};`);
    }
    expect(spec).toContain("await page.addInitScript(recordFrameErrors);");
    expect(spec).toContain("const split = splitThirdPartyErrors(errors, frameLogs);");
  });

  it("names third-party errors by route and origin, folding repeats", () => {
    expect(describeThirdPartyErrors([])).toBe("");
    expect(
      describeThirdPartyErrors([
        { route: "/", frame: "https://www.youtube.com/embed/a", source: null, message: "a" },
        { route: "/", frame: "https://www.youtube.com/embed/b", source: null, message: "b" },
        { route: "/contact", source: "https://cdn.example/x.js:1:1", message: "c" },
      ]),
    ).toBe(
      "3 uncaught errors thrown inside cross-origin frames, not counted: / (https://www.youtube.com ×2), /contact (unknown origin)",
    );
  });

  it("warns — never fails — on third-party errors alone, and says where", async () => {
    const result = await a11yAudit({
      site: { path: await tmpSite() },
      spawn: playwrightSpawn({
        totalViolations: 0,
        byImpact: {},
        thirdPartyErrors: [
          {
            route: "/",
            frame: "https://maps.example.com/embed",
            source: "https://maps.example.com/x.js:1:1",
            message: "boom",
          },
        ],
      }),
    });
    expect(result.status).toBe("warn");
    expect(result.summary).toContain(
      "1 uncaught error thrown inside cross-origin frames, not counted: / (https://maps.example.com)",
    );
  });
});

/**
 * #100 review, round 4: the two frame-walking steps of the spec, lifted into
 * functions so their safe directions can be held with fake frames. Every read
 * is bounded, and every "cannot tell" stays the site's.
 */
describe("audits/a11y — frame reads are bounded, and unreadable is the site's", () => {
  const TOP = "http://localhost:5173";
  const NEVER = () => new Promise<never>(() => undefined);
  // These tests hold time limits, so an unbounded regression must fail them
  // fast, not at the suite's 120 s test timeout.
  const FAST = 5_000;
  const logFrame = (url: string, read: () => Promise<unknown>) => ({
    url: () => url,
    evaluate: read,
  });

  it(
    "skips a frame with no document, and never waits on one",
    async () => {
      const main = logFrame(`${TOP}/`, async () => ["site broke"]);
      const unloaded = logFrame("", NEVER);
      const started = Date.now();
      const logs = await collectFrameErrorLogs([main, unloaded], main, TOP, isForeignUrl, 60_000);
      expect(Date.now() - started).toBeLessThan(1000);
      expect(logs).toEqual([{ url: `${TOP}/`, foreign: false, messages: ["site broke"] }]);
    },
    FAST,
  );

  it(
    "gives up on a frame that does not answer: no evidence from a cross-origin one, a hidden entry for the site's",
    async () => {
      const main = logFrame(`${TOP}/`, NEVER);
      const embed = logFrame("https://embed.example.com/w", NEVER);
      const answering = logFrame("https://other.example.com/x", async () => ["embed broke"]);
      const logs = await collectFrameErrorLogs(
        [main, embed, answering],
        main,
        TOP,
        isForeignUrl,
        50,
      );
      expect(logs).toEqual([
        { url: `${TOP}/`, foreign: false, messages: [null] },
        { url: "https://other.example.com/x", foreign: true, messages: ["embed broke"] },
      ]);
    },
    FAST,
  );

  it(
    "treats a read that throws like one that does not answer",
    async () => {
      const main = logFrame(`${TOP}/`, async () => {
        throw new Error("detached");
      });
      const embed = logFrame("https://embed.example.com/w", async () => {
        throw new Error("detached");
      });
      expect(await collectFrameErrorLogs([main, embed], main, TOP, isForeignUrl, 50)).toEqual([
        { url: `${TOP}/`, foreign: false, messages: [null] },
      ]);
    },
    FAST,
  );

  type Walkable = Parameters<typeof frameOnPathIsForeign>[0];
  const walkFrame = (url: string, children: Record<string, Walkable | null> = {}): Walkable => ({
    url: () => url,
    evaluateHandle: async (_fn, selector) => {
      const key = JSON.stringify(selector);
      if (!(key in children)) return { asElement: () => null };
      const child = children[key] ?? null;
      return { asElement: () => ({ contentFrame: async () => child }) };
    },
  });
  const walk = (main: Walkable, path: Array<string | string[]>, timeoutMs = 1000) =>
    frameOnPathIsForeign(main, path, TOP, isForeignUrl, resolveTargetElement, timeoutMs);

  it("finds a foreign document through same-origin wrappers and shadow selectors", async () => {
    const embed = walkFrame("https://embed.example.com/x");
    const wrapper = walkFrame(`${TOP}/wrapper`, { [JSON.stringify("iframe")]: embed });
    const main = walkFrame(`${TOP}/`, {
      [JSON.stringify("#wrap")]: wrapper,
      [JSON.stringify(["#host", "iframe"])]: embed,
    });
    expect(await walk(main, ["#wrap", "iframe"])).toBe(true);
    expect(await walk(main, [["#host", "iframe"]])).toBe(true);
    expect(await walk(main, ["#wrap"])).toBe(false);
  });

  it("calls a srcdoc facade the site's", async () => {
    const main = walkFrame(`${TOP}/`, { [JSON.stringify("#facade")]: walkFrame("about:srcdoc") });
    expect(await walk(main, ["#facade"])).toBe(false);
  });

  it(
    "keeps anything unresolvable the site's: no element, no frame, a throw, or no answer",
    async () => {
      const main = walkFrame(`${TOP}/`, { [JSON.stringify("#gone")]: null });
      // The selector no longer resolves (a frame removed before the walk).
      expect(await walk(main, ["#missing"])).toBe(false);
      // It resolves, but to something with no frame.
      expect(await walk(main, ["#gone"])).toBe(false);
      const throwing: Walkable = {
        url: () => `${TOP}/`,
        evaluateHandle: async () => {
          throw new Error("Frame was detached");
        },
      };
      expect(await walk(throwing, ["#x"])).toBe(false);
      const silent: Walkable = { url: () => `${TOP}/`, evaluateHandle: NEVER };
      const started = Date.now();
      expect(await walk(silent, ["#x"], 50)).toBe(false);
      expect(Date.now() - started).toBeLessThan(1000);
    },
    FAST,
  );

  it("the generated spec runs these exact functions and passes FRAME_READ_TIMEOUT_MS at both call sites", async () => {
    const spec = await specOf();
    for (const fn of [collectFrameErrorLogs, frameOnPathIsForeign]) {
      expect(spec).toContain(`const ${fn.name} = ${fn.toString()};`);
    }
    expect(spec).toContain("const FRAME_READ_TIMEOUT_MS = 2000;");
    // The limit is only as good as the calls that pass it: the settle's log
    // read, and the frame-path walk.
    expect(spec).toMatch(
      /collectFrameErrorLogs\(\s*page\.frames\(\),\s*page\.mainFrame\(\),\s*currentOrigin,\s*isForeignUrl,\s*FRAME_READ_TIMEOUT_MS,?\s*\)/,
    );
    expect(spec).toMatch(
      /frameOnPathIsForeign\(\s*page\.mainFrame\(\),\s*path,\s*currentOrigin,\s*isForeignUrl,\s*resolveTargetElement,\s*FRAME_READ_TIMEOUT_MS,?\s*\)/,
    );
  });

  it("bounds every navigation to about:blank, and never lets one throw", async () => {
    const spec = await specOf();
    const navigations = spec.match(/page\.goto\("about:blank"[^\n]*/g) ?? [];
    // One per axe route and one per smoke route.
    expect(navigations).toHaveLength(2);
    for (const line of navigations) {
      expect(line).toBe(
        'page.goto("about:blank", { timeout: ABOUT_BLANK_TIMEOUT_MS }).catch(() => {});',
      );
    }
    expect(spec).toContain("const ABOUT_BLANK_TIMEOUT_MS = 10_000;");
  });

  it("settles once more after the smoke loop: nothing held is ever dropped", async () => {
    const spec = await specOf();
    const smokeStart = spec.indexOf("for (const { path, name } of smokePages)");
    const loopEnd = spec.indexOf("\n  }\n", smokeStart);
    const byImpact = spec.indexOf("const byImpact = {};");
    expect(smokeStart).toBeGreaterThan(-1);
    expect(loopEnd).toBeGreaterThan(smokeStart);
    expect(spec.slice(loopEnd, byImpact)).toContain("await settleErrors();");
  });
});

/**
 * A blend mode axe-core has no function for (plus-lighter) crashes its
 * contrast rule. That one message shape is re-run around and named as not
 * measured; every other crash still fails as rule-errored.
 */
describe("audits/a11y — an unsupported blend mode is not measured, not a failure", () => {
  it("re-runs around axe's missing-blend-function TypeError and nothing else", () => {
    const on = (message: string | null | undefined, target: unknown = ["#over-grain"]) =>
      isExcludableBlendCrash({ message: message ?? null, nodes: [{ target }] });
    expect(on("blendFunctions[blendMode] is not a function")).toBe(true);
    expect(on("blendFunctions[blendMode] is not a function Skipping color-contrast rule.")).toBe(
      true,
    );
    for (const other of [
      null,
      "",
      'Unable to parse color "oklch(0.205 0 none)" Skipping color-contrast rule.',
      "fixture: document.title threw Skipping document-title rule.",
      "blendFunctions is not defined",
      "xblendFunctions[m] is not a function",
      "blendFunctions[blendMode] is not a constructor",
      "something[blendMode] is not a function",
    ]) {
      expect(on(other)).toBe(false);
    }
  });

  it("does not re-run around a blend crash it cannot exclude: no node, the root, a frame, a shadow root", () => {
    const message = "blendFunctions[blendMode] is not a function";
    expect(isExcludableBlendCrash({ message, nodes: [] })).toBe(false);
    expect(isExcludableBlendCrash({ message, nodes: [{ target: ["html"] }] })).toBe(false);
    expect(isExcludableBlendCrash({ message, nodes: [{ target: ["iframe", "html"] }] })).toBe(
      false,
    );
    expect(isExcludableBlendCrash({ message, nodes: [{ target: [] }] })).toBe(false);
    expect(isExcludableBlendCrash({ message, nodes: [{ target: ["iframe", "#x"] }] })).toBe(false);
    expect(isExcludableBlendCrash({ message, nodes: [{ target: [["#host", "p"]] }] })).toBe(false);
    expect(isExcludableBlendCrash({ message, nodes: [{ target: ["#x"] }] })).toBe(true);
    expect(isExcludableBlendCrash({ message, nodes: [{}] })).toBe(false);
  });

  it("names the count, the rule, the blend mode and each route, and is empty for none", () => {
    expect(describeBlendUnmeasured([])).toBe("");
    expect(
      describeBlendUnmeasured([
        { route: "/", rule: "color-contrast", blendMode: "plus-lighter", target: ["#a"] },
        { route: "/", rule: "color-contrast", blendMode: "plus-lighter", target: ["#b"] },
        { route: "/es", rule: "color-contrast", blendMode: "plus-lighter", target: ["#a"] },
        { route: "/es", rule: "color-contrast", blendMode: null, target: ["iframe", "#c"] },
      ]),
    ).toBe(
      '3 element(s) not measured for color-contrast — axe has no "plus-lighter" blend mode: / (2), /es (1); 1 element(s) not measured for color-contrast — axe has no function for this blend mode: /es (1)',
    );
  });

  it("warns — never fails — on blend-unmeasured elements alone, and says where", async () => {
    const result = await a11yAudit({
      site: { path: await tmpSite() },
      spawn: playwrightSpawn({
        totalViolations: 0,
        byImpact: {},
        blendUnmeasured: [
          { route: "/", rule: "color-contrast", blendMode: "plus-lighter", target: ["#a"] },
        ],
      }),
    });
    expect(result.status).toBe("warn");
    expect(result.summary).toContain(
      '; 1 element(s) not measured for color-contrast — axe has no "plus-lighter" blend mode: / (1)',
    );
  });

  it("keeps a clean run's line when there is nothing to name", async () => {
    const result = await a11yAudit({
      site: { path: await tmpSite() },
      spawn: playwrightSpawn({ totalViolations: 0, byImpact: {}, blendUnmeasured: [] }),
    });
    expect(result.status).toBe("pass");
    expect(result.summary).not.toContain("not measured");
  });

  it("the generated spec runs these exact functions, and re-runs only the crashed rule", async () => {
    const spec = await specOf();
    for (const fn of [
      isExcludableBlendCrash,
      unsupportedBlendModeAt,
      reincludedChildren,
      canExcludeBlendNode,
      sameBlendTargets,
    ]) {
      expect(spec).toContain(`const ${fn.name} = ${fn.toString()};`);
    }
    expect(spec).toContain("rerun = await runAxe([rule], excluded);");
    expect(spec).toContain("blendUnmeasured: blendSkipped,");
  });
});

/**
 * #2322: text the same colour as its ground. axe-core files a node whose ratio
 * truncates to 1:1 under `incomplete` with `messageKey: "equalRatio"` ("Element
 * has a 1:1 contrast ratio with the background"), so invisible text read as a
 * clean page. These hold the edges; the live spec test proves axe produces it.
 */
describe("audits/a11y — the #2322 detection's pure pieces", () => {
  const keyed = (messageKey: string, extra: Record<string, unknown> = {}) => ({
    id: "color-contrast",
    data: { messageKey, ...extra },
  });
  const same = (target: string, fg = "#ffffff", bg = "#ffffff") => ({
    target: [target],
    any: [keyed("equalRatio", { fgColor: fg, bgColor: bg, contrastRatio: 1 })],
  });

  it("returns only the color-contrast nodes axe found at 1:1 against their ground", () => {
    const white = same("#white");
    const gradient = { target: ["#gradient"], any: [keyed("bgGradient")] };
    const image = { target: ["#hero"], any: [keyed("bgImage")] };
    const obscured = { target: ["#under"], any: [keyed("elmPartiallyObscured")] };
    const band = {
      target: ["#band"],
      any: [keyed("colorParse", { colorParse: "oklch(0.2 0 none)" })],
    };
    expect(
      equalContrastNodes({
        incomplete: [
          // Another rule's node carrying the same key must not be counted,
          // and it comes first, so reading the first rule would find nothing.
          { id: "link-in-text-block", nodes: [same("#link")] },
          { id: "color-contrast", nodes: [white, gradient, image, obscured, band] },
        ],
      }),
    ).toEqual([white]);
  });

  // Mutation 4: a detection that looked only at the first node would miss it.
  it("finds a 1:1 node that comes after a node incomplete for another reason", () => {
    const gradient = { target: ["#gradient"], any: [keyed("bgGradient")] };
    const second = same("#second");
    const third = same("#third", "#000000", "#000000");
    expect(
      equalContrastNodes({
        incomplete: [{ id: "color-contrast", nodes: [gradient, second, third] }],
      }),
    ).toEqual([second, third]);
  });

  it("finds the key in any of axe's three check lists, and tolerates null data", () => {
    const inAll = { target: ["#a"], all: [keyed("equalRatio")] };
    const inNone = { target: ["#b"], none: [keyed("equalRatio")] };
    const noData = { target: ["#c"], any: [{ id: "color-contrast", data: null }, null] };
    expect(
      equalContrastNodes({
        incomplete: [{ id: "color-contrast", nodes: [inAll, inNone, noData] }],
      }),
    ).toEqual([inAll, inNone]);
  });

  it("returns nothing when the rule is not incomplete at all", () => {
    expect(equalContrastNodes({})).toEqual([]);
    expect(equalContrastNodes({ incomplete: [] })).toEqual([]);
    expect(equalContrastNodes({ incomplete: [{ id: "color-contrast" }] })).toEqual([]);
  });

  // Mutation 2: every OTHER incomplete reason, read from axe's own message
  // table, so a key axe adds is covered the day it ships. Each stays out.
  it("reports none of color-contrast's other incomplete reasons, as axe itself lists them", () => {
    const fromAxePlaywright = createRequire(
      createRequire(import.meta.url).resolve("@axe-core/playwright"),
    );
    const axe = fromAxePlaywright("axe-core") as {
      _audit: { data: { checks: Record<string, { messages: { incomplete: object } }> } };
    };
    const keys = Object.keys(axe._audit.data.checks["color-contrast"]?.messages.incomplete ?? {});
    // Not vacuous: the key that IS reported is in axe's table, beside a dozen others.
    expect(keys).toContain("equalRatio");
    const others = keys.filter((k) => k !== "equalRatio");
    expect(others.length).toBeGreaterThanOrEqual(10);
    const nodes = others.map((k) => ({ target: [`#${k}`], any: [keyed(k)] }));
    expect(equalContrastNodes({ incomplete: [{ id: "color-contrast", nodes }] })).toEqual([]);
  });

  it("names the count and up to two colour pairs axe measured at 1:1", () => {
    expect(contrastEqualHelp([same("#a"), same("#b")])).toBe(
      "2 element(s) the same colour as the background behind them (1:1 contrast: #ffffff on #ffffff), so they cannot be seen — give the text a colour that contrasts with that background",
    );
    expect(
      contrastEqualHelp([
        same("#a"),
        same("#b", "#000000", "#000000"),
        same("#c", "#fefefe", "#ffffff"),
      ]),
    ).toContain("(1:1 contrast: #ffffff on #ffffff, #000000 on #000000, +1 more)");
    // 1:1 is a truncated ratio, not identical colours: the text colour is named first.
    expect(contrastEqualHelp([same("#a", "#fefefe", "#ffffff")])).toContain(
      "(1:1 contrast: #fefefe on #ffffff)",
    );
    // No colours recorded: still a count and the remedy, no empty "()".
    expect(contrastEqualHelp([{ any: [keyed("equalRatio")] }])).toBe(
      "1 element(s) the same colour as the background behind them (1:1 contrast), so they cannot be seen — give the text a colour that contrasts with that background",
    );
  });

  // #2330: a node the pixels could not judge is not a measured defect, and says so.
  it("counts the nodes the pixel check could not confirm apart, with why", () => {
    const framed = { ...same("#f"), target: ["iframe", "p"], unconfirmed: "unresolved" as const };
    const gone = { ...same("#g"), unconfirmed: "unresolved" as const };
    const errored = { ...same("#e"), unconfirmed: "error" as const };
    expect(contrastEqualHelp([same("#a"), framed, gone, errored, errored])).toBe(
      "1 element(s) the same colour as the background behind them (1:1 contrast: #ffffff on #ffffff), so they cannot be seen — give the text a colour that contrasts with that background; 4 more element(s) axe measured at 1:1 that the pixel check could not confirm (1 in a frame, 1 not found again, 2 its check errored) — look at each",
    );
    // None confirmed: nothing says it cannot be seen.
    // The colours are the confirmed ones', not every node's.
    const mixed = contrastEqualHelp([
      same("#a", "#000000", "#000000"),
      { ...same("#b", "#ffffff", "#ffffff"), unconfirmed: "error" as const },
    ]);
    expect(mixed).toContain("(1:1 contrast: #000000 on #000000)");
    expect(contrastEqualHelp([framed])).toBe(
      "1 element(s) axe measured at 1:1: #ffffff on #ffffff that the pixel check could not confirm (1 in a frame) — look at each",
    );
  });

  // Injected with toString(), so it must not lean on anything outside itself.
  it("each piece survives serialization into the spec", () => {
    const revivedDetect = new Function(
      `return (${equalContrastNodes.toString()});`,
    )() as typeof equalContrastNodes;
    const white = same("#white");
    expect(revivedDetect({ incomplete: [{ id: "color-contrast", nodes: [white] }] })).toEqual([
      white,
    ]);
    const revivedHelp = new Function(
      `return (${contrastEqualHelp.toString()});`,
    )() as typeof contrastEqualHelp;
    expect(revivedHelp([white])).toContain("1 element(s) the same colour");
  });
});

/**
 * A PNG as Chromium writes one (8-bit, not interlaced), built here so the
 * decoder meets every row filter. Each row of `rows` is RGB(A) bytes; the
 * filter for row y is `filters[y % filters.length]`.
 */
function png(
  w: number,
  rows: number[][],
  { alpha = false, filters = [0, 1, 2, 3, 4], depth = 8 } = {},
): Uint8Array {
  const bpp = alpha ? 4 : 3;
  const raw: number[] = [];
  let prev = new Array<number>(w * bpp).fill(0);
  rows.forEach((row, y) => {
    const f = filters[y % filters.length]!;
    raw.push(f);
    for (let x = 0; x < row.length; x++) {
      const left = x >= bpp ? row[x - bpp]! : 0;
      const up = prev[x]!;
      const corner = x >= bpp ? prev[x - bpp]! : 0;
      let pred = 0;
      if (f === 1) pred = left;
      else if (f === 2) pred = up;
      else if (f === 3) pred = (left + up) >> 1;
      else if (f === 4) {
        const est = left + up - corner;
        const pa = Math.abs(est - left);
        const pb = Math.abs(est - up);
        const pc = Math.abs(est - corner);
        pred = pa <= pb && pa <= pc ? left : pb <= pc ? up : corner;
      }
      raw.push((row[x]! - pred + 256) & 255);
    }
    prev = row;
  });
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    return Buffer.concat([len, Buffer.from(type, "latin1"), data, Buffer.alloc(4)]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(rows.length, 4);
  ihdr[8] = depth;
  ihdr[9] = alpha ? 6 : 2;
  const deflated = deflateSync(Buffer.from(raw));
  // Two IDAT chunks, as a large screenshot has.
  const half = Math.floor(deflated.length / 2);
  return new Uint8Array(
    Buffer.concat([
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      chunk("IHDR", ihdr),
      chunk("IDAT", deflated.subarray(0, half)),
      chunk("IDAT", deflated.subarray(half)),
      chunk("IEND", Buffer.alloc(0)),
    ]),
  );
}

/** A w x h image of varied pixels, so every filter has real neighbours. */
function pixels(w: number, h: number, bpp = 3, nudge?: { at: number; by: number }): number[][] {
  const rows: number[][] = [];
  for (let y = 0; y < h; y++) {
    const row: number[] = [];
    for (let x = 0; x < w * bpp; x++) row.push((x * 37 + y * 91 + 13) % 251);
    rows.push(row);
  }
  if (nudge) {
    const row = rows[Math.floor(nudge.at / (w * bpp))]!;
    const i = nudge.at % (w * bpp);
    row[i] = row[i]! + nudge.by;
  }
  return rows;
}

describe("audits/a11y — the #2322 pixel check's pure pieces", () => {
  const inflate = (d: Uint8Array) => new Uint8Array(inflateSync(d));

  it("reads identical pixels as the same through every PNG row filter", () => {
    const a = png(7, pixels(7, 10));
    // Same pixels, other filters: different bytes, same image.
    const b = png(7, pixels(7, 10), { filters: [4, 3, 2, 1, 0] });
    expect(Buffer.compare(Buffer.from(a), Buffer.from(b))).not.toBe(0);
    expect(samePixels(a, b, inflate, 0)).toBe(true);
  });

  it("holds the tolerance exactly: within it is the same, one past it is not", () => {
    // A red channel late in the image, on a row filtered by Paeth.
    const at = 9 * 7 * 3 + 6;
    const base = png(7, pixels(7, 10));
    const within = png(7, pixels(7, 10, 3, { at, by: EQUAL_PIXEL_TOLERANCE }));
    const past = png(7, pixels(7, 10, 3, { at, by: EQUAL_PIXEL_TOLERANCE + 1 }));
    expect(samePixels(base, within, inflate, EQUAL_PIXEL_TOLERANCE)).toBe(true);
    expect(samePixels(base, past, inflate, EQUAL_PIXEL_TOLERANCE)).toBe(false);
    expect(samePixels(within, base, inflate, EQUAL_PIXEL_TOLERANCE)).toBe(true);
    expect(samePixels(base, within, inflate, 0)).toBe(false);
  });

  it("is measured at 2, not guessed wider", () => {
    expect(EQUAL_PIXEL_TOLERANCE).toBe(2);
  });

  it("reads RGBA, compares colour only, and calls boxes of another size different", () => {
    const rgba = pixels(5, 4, 4);
    const otherAlpha = rgba.map((row) => row.map((v, i) => (i % 4 === 3 ? 255 - v : v)));
    expect(
      samePixels(png(5, rgba, { alpha: true }), png(5, otherAlpha, { alpha: true }), inflate, 0),
    ).toBe(true);
    const rgb = rgba.map((row) => row.filter((_, i) => i % 4 !== 3));
    expect(samePixels(png(5, rgba, { alpha: true }), png(5, rgb), inflate, 0)).toBe(true);
    expect(samePixels(png(5, pixels(5, 4)), png(5, pixels(5, 5)), inflate, 0)).toBe(false);
    expect(samePixels(png(5, pixels(5, 4)), png(4, pixels(4, 4)), inflate, 0)).toBe(false);
  });

  it("compares only inside the given regions, clamped to the image", () => {
    // Channel 7 is pixel (2, 0); channel 3*4*2 + 1 is pixel (0, 2).
    const base = png(4, pixels(4, 3));
    const nudged = png(4, pixels(4, 3, 3, { at: 7, by: 40 }));
    expect(samePixels(base, nudged, inflate, 2, [[0, 1, 4, 2]])).toBe(true);
    expect(samePixels(base, nudged, inflate, 2, [[2, 0, 1, 1]])).toBe(false);
    // A region partly off the image, and one fractional, both still cover (2, 0).
    expect(samePixels(base, nudged, inflate, 2, [[-3, -3, 6, 4]])).toBe(false);
    expect(samePixels(base, nudged, inflate, 2, [[2.5, 0.2, 0.2, 0.2]])).toBe(false);
    // Several regions: the change is in the second.
    expect(
      samePixels(base, nudged, inflate, 2, [
        [0, 2, 1, 1],
        [1, 0, 2, 1],
      ]),
    ).toBe(false);
    // No regions given: the whole image.
    expect(samePixels(base, nudged, inflate, 2, null)).toBe(false);
  });

  it("throws on a PNG it cannot decode, rather than guess", () => {
    const sixteen = png(2, pixels(2, 2), { depth: 16 });
    expect(() => samePixels(sixteen, sixteen, inflate, 0)).toThrow(/unsupported PNG/);
    expect(() => samePixels(new Uint8Array(20), new Uint8Array(20), inflate, 0)).toThrow(
      /not a PNG/,
    );
  });

  /**
   * A page whose one element's three screenshots are given, recording what
   * screenEqualNode asked of it. `shots` entries that are Errors throw; one
   * asked for past the last is `loud`.
   */
  function fakePage(
    shots: Array<Uint8Array | Error>,
    { resolves = true, field = null as { tagName: string; value: string } | null } = {},
  ) {
    const log: string[] = [];
    const args: unknown[] = [];
    const disposed: string[] = [];
    let shot = 0;
    const saved: SavedPaint = [];
    const paint = {
      evaluate: async (fn: (s: SavedPaint) => void) => {
        log.push(`restore:${fn.name}`);
        fn(saved);
      },
      dispose: async () => void disposed.push("paint"),
    };
    const node = field ?? { tagName: "P", value: "" };
    const clips: unknown[] = [];
    const el = {
      evaluate: async <R, A>(fn: (e: Element, arg: A) => R, arg?: A) =>
        fn(node as unknown as Element, arg as A),
      screenshot: async () => {
        // Past the shots given: the text forced to show, every pixel changed.
        const s = shots[shot++] ?? loud;
        log.push(field ? `shot:${field.value}` : "shot");
        if (s instanceof Error) throw s;
        return s!;
      },
      evaluateHandle: async (fn: (e: Element) => unknown) => {
        log.push(`hide:${fn.name}`);
        return paint;
      },
      scrollIntoViewIfNeeded: async () => undefined,
      dispose: async () => void disposed.push("element"),
    };
    const page = {
      screenshot: async (opts: object) => {
        clips.push((opts as { clip?: unknown }).clip);
        return el.screenshot();
      },
      evaluate: async () => void log.push("top"),
      evaluateHandle: async (fn: unknown, arg: unknown) => {
        args.push(arg);
        return {
          asElement: () => (resolves ? el : null),
          dispose: async () => void disposed.push(resolves ? "element" : "null-handle"),
        };
      },
    };
    return { page, log, args, disposed, clips };
  }
  /** Painted twice, hidden, black, white, hidden again: invisible text. */
  const INVISIBLE_SHOTS = () => [text, text, text, text, loud, text];
  const deps = {
    resolveTargetElement: () => null,
    hideTextPaint: function hideTextPaint() {
      return [] as SavedPaint;
    },
    restoreTextPaint: function restoreTextPaint() {},
    samePixels,
    ownTextRegions: () => ({ regions: null, overflows: false, view: null }),
    forceTextPaint: function forceTextPaint() {},
    scrollToOwnText: () => ({ from: null, around: false }),
    inflate,
    tolerance: EQUAL_PIXEL_TOLERANCE,
    timeout: 5000,
  };
  const plain = png(4, pixels(4, 3));
  const text = png(4, pixels(4, 3, 3, { at: 7, by: 40 }));
  const loud = png(
    4,
    pixels(4, 3).map((row) => row.map((v) => 255 - v)),
  );

  it("reports a node whose text changes nothing when hidden: invisible", async () => {
    const f = fakePage(INVISIBLE_SHOTS());
    expect(await screenEqualNode(f.page, ["#same"], deps)).toBe("invisible");
    // Two painted shots before anything is touched, one hidden, two with the
    // text forced to show, one hidden again; nothing after the last restore.
    expect(f.log).toEqual([
      "top",
      "shot",
      "shot",
      "hide:hideTextPaint",
      "shot",
      "shot",
      "shot",
      "restore:restoreTextPaint",
      "hide:hideTextPaint",
      "shot",
      "restore:restoreTextPaint",
    ]);
  });

  it("applies the measured tolerance: mid-tone text hidden within 2 is still invisible", async () => {
    // Same-colour mid-tone text differs from its hidden box by up to 2 (measured).
    const hidden = png(4, pixels(4, 3, 3, { at: 7, by: 40 + EQUAL_PIXEL_TOLERANCE }));
    const f = fakePage([text, text, hidden, text, loud, hidden]);
    expect(await screenEqualNode(f.page, ["#mid"], deps)).toBe("invisible");
    const past = png(4, pixels(4, 3, 3, { at: 7, by: 40 + EQUAL_PIXEL_TOLERANCE + 1 }));
    expect(await screenEqualNode(fakePage([text, text, past]).page, ["#mid"], deps)).toBe("drawn");
  });

  it("compares the painted and hidden shots only where the node's own text paints", async () => {
    const regions: Array<unknown> = [];
    const tolerances: number[] = [];
    const spyDeps = {
      ...deps,
      ownTextRegions: () => ({
        regions: [[0, 1, 4, 2]] as [number, number, number, number][],
        overflows: false,
        view: null,
      }),
      samePixels: (
        a: Uint8Array,
        b: Uint8Array,
        inf: (d: Uint8Array) => Uint8Array,
        tol: number,
        r?: unknown,
      ) => {
        regions.push(r);
        tolerances.push(tol);
        return samePixels(a, b, inf, tol, r as [number, number, number, number][] | null);
      },
    };
    // The change is at (2, 0), outside the text's region: not the text.
    const f = fakePage([text, text, plain, text, loud, text]);
    expect(await screenEqualNode(f.page, ["#icon"], spyDeps)).toBe("invisible");
    expect(regions).toEqual(Array(4).fill([[0, 1, 4, 2]]));
    // All four comparisons, the unsettled one too, at the measured tolerance.
    expect(tolerances).toEqual(Array(4).fill(EQUAL_PIXEL_TOLERANCE));
  });

  // #2332: text scrolled out of its own scroller is judged where a visitor can read it.
  it("measures after the scroll to the node's own text, and scrolls it back at the end", async () => {
    const field = Object.assign(
      { tagName: "DIV", value: "", at: [400, 0] },
      { scrollTo: (o: { left: number; top: number }) => void (field.at = [o.left, o.top]) },
    );
    const measuredAt: number[][] = [];
    const scrolling = {
      ...deps,
      scrollToOwnText: () => {
        field.at = [0, 0];
        return { from: [400, 0] as [number, number], around: false };
      },
      ownTextRegions: () => {
        measuredAt.push(field.at);
        return { regions: null, overflows: false, view: null };
      },
    };
    expect(
      await screenEqualNode(fakePage(INVISIBLE_SHOTS(), { field }).page, ["#row"], scrolling),
    ).toBe("invisible");
    expect(measuredAt).toEqual([[0, 0]]);
    expect(field.at).toEqual([400, 0]);
  });

  it("names a node whose text is off the screen, without judging it", async () => {
    const field = { tagName: "INPUT", value: "" };
    const f = fakePage([text, text, text], { field });
    const spill = {
      ...deps,
      ownTextRegions: () => ({ regions: null, overflows: true, view: null }),
    };
    expect(await screenEqualNode(f.page, ["#spill"], spill)).toBe("overflow");
    expect(f.log.filter((l) => l.startsWith("shot"))).toEqual([]);
    expect(field.value).toBe("");
  });

  it("judges spilled text, or text a scroll box held, on the viewport's own pixels", async () => {
    const clip = { x: 1, y: 2, width: 4, height: 3 };
    const view = {
      clip,
      regions: [[0, 0, 4, 3]] as [number, number, number, number][],
      cut: false,
    };
    const seen = { regions: null, overflows: true, view };
    const f = fakePage(INVISIBLE_SHOTS());
    const spill = { ...deps, ownTextRegions: () => seen };
    expect(await screenEqualNode(f.page, ["#spill"], spill)).toBe("invisible");
    expect(f.clips).toEqual(Array(6).fill(clip));
    const g = fakePage([text, text, plain]);
    const low = {
      ...deps,
      scrollToOwnText: () => ({ from: null, around: true }),
      ownTextRegions: () => ({ ...seen, overflows: false }),
    };
    expect(await screenEqualNode(g.page, ["#low"], low)).toBe("drawn");
    expect(g.clips).toEqual(Array(3).fill(clip));
    const cut = { ...deps, ownTextRegions: () => ({ ...seen, view: { ...view, cut: true } }) };
    expect(await screenEqualNode(fakePage([]).page, ["#cut"], cut)).toBe("overflow");
    // Nothing painted there shows: not on the screen after all.
    const nowhere = fakePage([text, text, text, text, text]);
    expect(await screenEqualNode(nowhere.page, ["#nowhere"], spill)).toBe("overflow");
    // In its own box, it keeps the element's screenshot.
    const own = fakePage(INVISIBLE_SHOTS());
    await screenEqualNode(own.page, ["#own"], deps);
    expect(own.clips).toEqual([]);
  });

  it("judges an empty field on a probe value, and empties it again", async () => {
    const field = { tagName: "INPUT", value: "" };
    const f = fakePage(INVISIBLE_SHOTS(), { field });
    expect(await screenEqualNode(f.page, ["#email"], deps)).toBe("invisible");
    expect(f.log.filter((l) => l.startsWith("shot"))).toEqual(Array(6).fill("shot:Mg Wy 0"));
    expect(field.value).toBe("");
    // A textarea too, and emptied on an error.
    const g = { tagName: "TEXTAREA", value: "" };
    const tf = fakePage([text, text, new Error("x")], { field: g });
    await screenEqualNode(tf.page, ["#t"], deps);
    expect(tf.log.filter((l) => l.startsWith("shot"))).toEqual([
      "shot:Mg Wy 0",
      "shot:Mg Wy 0",
      "shot:Mg Wy 0",
    ]);
    expect(g.value).toBe("");
    const typed = { tagName: "INPUT", value: "hello" };
    await screenEqualNode(fakePage([text, text, text], { field: typed }).page, ["#i"], deps);
    expect(typed.value).toBe("hello");
  });

  it("fills a number field with a digit, and leaves a field that refuses both probes as it is", async () => {
    // A field that, like Chromium's number input, refuses anything but digits.
    const digitsOnly = (accepts: RegExp) => {
      let v = "";
      return {
        tagName: "INPUT",
        get value() {
          return v;
        },
        set value(next: string) {
          v = next === "" || accepts.test(next) ? next : "";
        },
      };
    };
    const number = digitsOnly(/^\d+$/);
    const f = fakePage(INVISIBLE_SHOTS(), { field: number });
    await screenEqualNode(f.page, ["#guests"], deps);
    expect(f.log.filter((l) => l.startsWith("shot"))).toEqual(Array(6).fill("shot:80"));
    expect(number.value).toBe("");
    // A date field takes neither: judged on what it draws, never written.
    const date = digitsOnly(/^\d{4}-\d{2}-\d{2}$/);
    const g = fakePage(INVISIBLE_SHOTS(), { field: date });
    await screenEqualNode(g.page, ["#when"], deps);
    expect(g.log.filter((l) => l.startsWith("shot"))).toEqual(Array(6).fill("shot:"));
  });

  it("drops a node whose text changes the pixels: drawn", async () => {
    const f = fakePage([text, text, plain]);
    expect(await screenEqualNode(f.page, ["#drawn"], deps)).toBe("drawn");
  });

  it("drops a box that changed by itself between the painted shots: unsettled", async () => {
    // Hidden equal to the first shot: read naively, that is invisible.
    const f = fakePage([text, plain, text]);
    expect(await screenEqualNode(f.page, ["#carousel"], deps)).toBe("unsettled");
    // Decided before the paint is touched.
    expect(f.log).toEqual(["top", "shot", "shot"]);
  });

  // #2331: a popup over the node, or a slider that carried it away.
  it("names a node whose text cannot be made to show, black or white: unsettled", async () => {
    const colours: string[] = [];
    const recording = { ...deps, forceTextPaint: (_: Element, c: string) => void colours.push(c) };
    const covered = fakePage([text, text, text, text, text]);
    expect(await screenEqualNode(covered.page, ["#covered"], recording)).toBe("unsettled");
    expect(colours).toEqual(["#000", "#fff"]);
    expect(covered.log.at(-1)).toBe("restore:restoreTextPaint");
    // The forced text shows, but hidden again the box is not what it was: the
    // popup closed in between.
    const closed = fakePage([text, text, text, text, loud, loud]);
    expect(await screenEqualNode(closed.page, ["#closed"], deps)).toBe("unsettled");
  });

  it("resolves the target's one entry whole: a shadow path is walked, never joined", async () => {
    const f = fakePage([text, text, text]);
    await screenEqualNode(f.page, [["#host", "p"]], deps);
    expect(f.args).toEqual([["#host", "p"]]);
    const g = fakePage([text, text, text]);
    await screenEqualNode(g.page, ["#plain"], deps);
    expect(g.args).toEqual(["#plain"]);
  });

  it("keeps a node in a frame reported without touching the page", async () => {
    const f = fakePage([text, plain, text]);
    expect(await screenEqualNode(f.page, ["iframe", "p"], deps)).toBe("unresolved");
    expect(f.args).toEqual([]);
    expect(await screenEqualNode(f.page, [], deps)).toBe("unresolved");
    expect(await screenEqualNode(f.page, "#bare", deps)).toBe("unresolved");
  });

  it("keeps a node that resolves to no element reported", async () => {
    const f = fakePage([text, plain, text], { resolves: false });
    expect(await screenEqualNode(f.page, ["#gone"], deps)).toBe("unresolved");
    expect(f.disposed).toEqual(["null-handle"]);
  });

  it("keeps a node reported when a screenshot throws, and restores the paint it hid", async () => {
    // Throws on the hidden shot, after the paint was hidden: restored anyway.
    const f = fakePage([text, text, new Error("Timeout 5000ms exceeded")]);
    expect(await screenEqualNode(f.page, ["#slow"], deps)).toBe("error");
    expect(f.log).toEqual([
      "top",
      "shot",
      "shot",
      "hide:hideTextPaint",
      "shot",
      "restore:restoreTextPaint",
    ]);
    const g = fakePage([new Error("Element is not visible")]);
    expect(await screenEqualNode(g.page, ["#hidden"], deps)).toBe("error");
    // A PNG it cannot decode is an error too, never a verdict.
    const bad = png(2, pixels(2, 2), { depth: 16 });
    const h = fakePage([bad, bad, bad]);
    expect(await screenEqualNode(h.page, ["#odd"], deps)).toBe("error");
  });

  it("disposes every handle it made, on every path", async () => {
    for (const shots of [
      [text, text, plain],
      [text, text, new Error("x")],
    ]) {
      const f = fakePage(shots);
      await screenEqualNode(f.page, ["#n"], deps);
      expect(f.disposed.sort()).toEqual(["element", "paint"]);
    }
    // Hidden twice, so two paint handles.
    const f = fakePage(INVISIBLE_SHOTS());
    await screenEqualNode(f.page, ["#n"], deps);
    expect(f.disposed.sort()).toEqual(["element", "paint", "paint"]);
  });

  it("bounds the whole run's check by a time budget, and names what it left unchecked", async () => {
    expect(EQUAL_CHECK_BUDGET_MS).toBe(90_000);
    const spec = await specOf();
    expect(spec).toContain("const EQUAL_CHECK_BUDGET_MS = 90000;");
    // Checked before each node, counted across routes (declared once, outside the loop).
    const declared = spec.indexOf("let equalCheckMs = 0;");
    const loop = spec.indexOf("for (const { path, name, placeholder404Ok, sourceAbsent");
    expect(declared).toBeGreaterThan(-1);
    expect(declared).toBeLessThan(loop);
    expect(spec).toMatch(
      /if \(equalCheckMs >= EQUAL_CHECK_BUDGET_MS\) \{\s+equalRatioVisible\.push\(\{ route: name, target: n\.target, reason: "unchecked" \}\);\s+continue;/,
    );
    expect(spec).toContain("equalCheckMs += Date.now() - checkStarted;");
    // The clock starts before the check and stops after it.
    const gate = spec.indexOf("if (equalCheckMs >= EQUAL_CHECK_BUDGET_MS) {");
    const started = spec.indexOf("const checkStarted = Date.now();");
    const check = spec.indexOf("await screenEqualNode(page, n.target, {");
    const counted = spec.indexOf("equalCheckMs += Date.now() - checkStarted;");
    expect(gate).toBeLessThan(started);
    expect(started).toBeLessThan(check);
    expect(check).toBeLessThan(counted);
  });

  it("says where the budget left nodes unchecked, and nothing for checked ones", () => {
    expect(
      describeEqualUnchecked([
        { route: "/", reason: "unchecked" },
        { route: "/", reason: "drawn" },
        { route: "/a", reason: "unchecked" },
        { route: "/", reason: "unchecked" },
      ]),
    ).toBe(
      "3 element(s) measured at 1:1 not checked for visibility — the run's time budget ran out: / (2), /a (1)",
    );
    expect(describeEqualUnchecked([{ route: "/", reason: "drawn" }])).toBe("");
  });

  it("warns — never passes clean, never fails — when the budget left a node unchecked", async () => {
    const result = await a11yAudit({
      site: { path: await tmpSite() },
      spawn: playwrightSpawn({
        totalViolations: 0,
        byImpact: {},
        equalRatioVisible: [
          { route: "/", target: ["#a"], reason: "drawn" },
          { route: "/", target: ["#b"], reason: "unchecked" },
        ],
      }),
    });
    expect(result.status).toBe("warn");
    expect(result.summary).toContain(
      "; 1 element(s) measured at 1:1 not checked for visibility — the run's time budget ran out: / (1)",
    );
    const visibleOnly = await a11yAudit({
      site: { path: await tmpSite() },
      spawn: playwrightSpawn({
        totalViolations: 0,
        byImpact: {},
        equalRatioVisible: [{ route: "/", target: ["#a"], reason: "drawn" }],
      }),
    });
    expect(visibleOnly.status).toBe("pass");
  });

  // Injected with toString(), so it must not lean on anything outside itself.
  it("each piece survives serialization into the spec", async () => {
    const revivedSame = new Function(`return (${samePixels.toString()});`)() as typeof samePixels;
    expect(revivedSame(plain, plain, inflate, 0)).toBe(true);
    expect(revivedSame(plain, text, inflate, 0)).toBe(false);
    const revivedScreen = new Function(
      `return (${screenEqualNode.toString()});`,
    )() as typeof screenEqualNode;
    expect(await revivedScreen(fakePage(INVISIBLE_SHOTS()).page, ["#a"], deps)).toBe("invisible");
    expect(await revivedScreen(fakePage([text, text, plain]).page, ["#a"], deps)).toBe("drawn");
  });
});

describe("describeHydration (#1932)", () => {
  it("says nothing on a site that shows no marker, or that hydrated in time everywhere", () => {
    expect(describeHydration([])).toBe("");
    expect(
      describeHydration([
        { route: "/", wait: "settled", ms: 5000 },
        { route: "/a", wait: "not-waited", ms: 0 },
      ]),
    ).toBe("");
    expect(describeHydration([{ route: "/", wait: "marker", ms: 12 }])).toBe("");
  });

  it("names every route a marker site may have had scanned early", () => {
    expect(
      describeHydration([
        { route: "/", wait: "settled", ms: 5003 },
        { route: "/a", wait: "not-waited", ms: 0, late: true },
        { route: "/b", wait: "marker", ms: 40 },
      ]),
    ).toBe(
      "2 routes may have been scanned before hydrating: / (not hydrated after 5003 ms), /a (not waited for)",
    );
  });

  it("names a refused wait whatever the site writes", () => {
    expect(describeHydration([{ route: "/", wait: "refused", ms: 35, error: "EvalError" }])).toBe(
      "1 route may have been scanned before hydrating: / (wait refused: EvalError)",
    );
  });
});
