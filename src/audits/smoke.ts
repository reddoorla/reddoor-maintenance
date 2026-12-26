import { access, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { AuditResult } from "../types.js";
import type { AuditContext } from "./util/inject.js";
import { defaultSpawn, isSpawnTimeout } from "./util/spawn.js";
import { readSiteConfig } from "./util/site-config.js";
import { siteLabel } from "../util/site.js";
import { readTextIfExists } from "../util/fs.js";
import { hasSmokeResult } from "./smoke-fields.js";
import { PORT_ATTEMPTS, portInUse, spawnOutput, withPortRetry } from "../util/port-retry.js";

/** Persisted smoke verdict: the site's own `test:smoke` suite passed or failed. */
export type SmokeDetails = { ok: "pass" | "fail"; checkedAt: string };

/** Wall-clock budget for a site's own `test:smoke` run.
 *
 *  Measured, not guessed. reddoor-website's `Smoke test` step takes **4m57s** on a
 *  2-core GitHub runner with chromium already installed and `node_modules` warm
 *  (run 32413378638, 2026-08-20). The old budget was 5m00s — three seconds of
 *  headroom — and the fleet path is strictly heavier than that step: the site's
 *  `test:smoke` is `playwright install chromium && playwright test`, so the browser
 *  install lands INSIDE this budget, on a fresh clone, after `svelte-kit sync`.
 *
 *  So the budget was already effectively negative, and the medtech release (#133)
 *  pushed the suite past it: reddoor was killed at 5m03s and beachfront-dentistry
 *  at 5m04s — both the wall, not their suites.
 *
 *  15 minutes is ~3x the measured suite, leaving room for a site to grow a quarter's
 *  worth of specs before anyone has to think about this again, while still killing a
 *  genuinely wedged run far inside fleet-smoke.yml's 120-minute step backstop. */
export const SMOKE_TIMEOUT_MS = 15 * 60_000;

/** Wall-clock budget for the site's `pnpm build`, run before the suite (#1777).
 *  Separate from {@link SMOKE_TIMEOUT_MS} so a slow build cannot eat the suite's
 *  budget. gallerysonder's `pnpm build` took 12 s on a 4-core container
 *  (2026-10-27); 10 minutes only stops a wedged one. */
export const SMOKE_BUILD_TIMEOUT_MS = 10 * 60_000;

/** Summary prefix for a smoke run that produced no verdict at all.
 *
 *  A timeout is NOT a failing suite — it means the measurement never happened. The
 *  two must stay distinguishable: a failing suite is a finding about the site, an
 *  unmeasured one is a finding about this audit. Exported so the CI summary keys on
 *  the same constant the audit stamps, instead of re-describing it in a grep that
 *  can drift out of sync. */
export const SMOKE_UNMEASURED_PREFIX = "smoke: NOT MEASURED";

/** True when a smoke audit never reached a verdict.
 *
 *  The negation of {@link hasSmokeResult}, the write-back's own test: an unmeasured
 *  run carries no `details`, so the write-back preserves the prior verdict rather
 *  than recording a false fail. That is correct — and it is also why nothing
 *  surfaced it. This predicate is what makes it visible to CI.
 *
 *  Any smoke result without a verdict counts, not only the timeout's
 *  `NOT MEASURED` prefix (#1611): a spawn that throws (`EACCES`) comes back from
 *  `runOneAudit` as `smoke: unexpected error`, and an install that failed, as a
 *  skip. The one exception is a site with no suite to run, marked not applicable. */
export function isUnmeasuredSmoke(result: {
  audit: string;
  summary: string;
  details?: unknown;
  notApplicable?: true;
}): boolean {
  if (result.audit !== "smoke" || result.notApplicable === true) return false;
  // The write-back's own test for a verdict, so this line and the write gate agree.
  return !hasSmokeResult(result as AuditResult);
}

/** Render the "did every site actually get measured?" line for CI.
 *
 *  Emits `FLEET_SMOKE_UNMEASURED count=N sites=a,b` on EVERY run, count=0 included —
 *  deliberately, and for the same reason `FLEET_WRITE_SUMMARY` does. A gate that only
 *  prints on failure cannot be told apart from a gate that never ran, so the workflow
 *  treats an ABSENT line as a crash and a `count=0` line as a proven-clean sweep. That
 *  distinction is the whole point: this alarm exists because the previous one was
 *  structurally incapable of firing, and an alarm nobody has seen pass is not evidence.
 *
 *  Only `smoke` results are considered; other audits in the same pool are ignored.
 *  Sites are listed sorted by name. */
export function formatUnmeasuredSmokeSummary(
  results: ReadonlyArray<{
    audit: string;
    site: string;
    summary: string;
    details?: unknown;
    notApplicable?: true;
  }>,
): string {
  // Sorted: the pool hands results back in completion order, which changes from
  // night to night, and CI greps this line (#1677).
  const unmeasured = results
    .filter(isUnmeasuredSmoke)
    .map((r) => r.site)
    .sort();
  let out = "";
  if (unmeasured.length > 0) {
    out += `⚠ ${unmeasured.length} site(s) never measured: ${unmeasured.join("; ")}\n`;
  }
  out += `FLEET_SMOKE_UNMEASURED count=${unmeasured.length} sites=${unmeasured.join(",")}`;
  return out;
}

// ESC built from a char code so the regex source carries no literal control
// char (keeps `no-control-regex` quiet). Matches the SGR color codes Playwright emits.
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");

/**
 * Distill the actionable failure out of a Playwright run. The list reporter writes
 * its failing-test list — "N) [chromium] › file:line › title" followed by the
 * Error/Expected/Received head — plus an "N failed" tally to STDOUT; STDERR only
 * carries dev-server/npm noise (e.g. `[WebServer] npm warn …`). So summarize stdout
 * first (which test, and why) and fall back to stderr only when stdout yielded
 * nothing useful (a crash before the reporter ran). Capped so a runaway report
 * can't bloat the CLI summary.
 */
export function summarizeSmokeFailure(stdout: string, stderr: string): string {
  const lines = stdout
    .replace(ANSI, "")
    .split("\n")
    .map((l) => l.trim());
  const failing: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line === undefined) continue;
    // The list reporter numbers each failing test: "1) [chromium] › file › title".
    if (/^\d+\)\s/.test(line)) {
      failing.push(line);
      // Grab the next 3 NON-BLANK lines — the Error:/Expected:/Received: head.
      // Skip blanks without spending the budget, and stop at the next failing block.
      let taken = 0;
      for (let j = i + 1; j < lines.length && taken < 3; j++) {
        const next = lines[j];
        if (!next) continue;
        if (/^\d+\)\s/.test(next)) break;
        failing.push(next);
        taken++;
      }
      break;
    }
  }
  const tally = lines.find((l) => l !== undefined && /\b\d+\s+failed\b/.test(l));
  const distilled = [tally, ...failing].filter(Boolean).join(" | ");
  if (distilled) return distilled.slice(0, 300);
  const err = stderr.replace(ANSI, "").trim();
  return err ? err.slice(0, 200) : "no reporter output";
}

/** What a failed build says went wrong. vite prints its warnings first, then
 *  `error during build:` with the message and only after it the stack, so
 *  neither the head nor the tail of the output is the error: quote from the
 *  last `error during build:`, else the tail. */
export function buildFailureTail(stdout: string, stderr: string): string {
  const out = (stderr.trim() ? stderr : stdout).replace(ANSI, "").trim();
  if (!out) return "no build output";
  const at = out.lastIndexOf("error during build:");
  const quoted = at >= 0 ? out.slice(at, at + 200) : out.slice(-200);
  return quoted.replace(/\s+/g, " ").trim();
}

/**
 * R3.2: a site whose `package.json` has no `test:smoke` script (or no
 * `package.json` at all) has simply not adopted the suite yet — treat both
 * the same as "can't tell", NOT as a failure. Read BEFORE spawning so a
 * not-yet-adopted site never pays a real `pnpm` invocation.
 *
 * A `package.json` that exists but cannot be read or parsed (a merge-conflict
 * marker) is neither: the site may well have a suite, so it is a measurement
 * that broke, never "not applicable" (#1605).
 */
async function smokeScriptState(
  sitePath: string,
): Promise<"no" | string | { build: boolean; suite: string }> {
  let raw: string;
  try {
    raw = await readFile(join(sitePath, "package.json"), "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return "no";
    return `package.json unreadable — ${String(err)}`;
  }
  try {
    const pkg = JSON.parse(raw) as { scripts?: Record<string, string> };
    const suite = pkg.scripts?.["test:smoke"];
    return typeof suite === "string"
      ? { build: typeof pkg.scripts?.build === "string", suite }
      : "no";
  } catch (err) {
    return `package.json unparseable — ${String(err)}`;
  }
}

/** The Playwright config names Playwright itself looks for. */
const PLAYWRIGHT_CONFIGS = ["ts", "js", "mts", "mjs", "cts", "cjs"].map(
  (ext) => `playwright.config.${ext}`,
);

/**
 * True when the suite's own server makes the build, so a build before it is a
 * second one (#1801): the site is on `reddoor.gateServer: "preview"` (or the
 * REDDOOR_GATE_SERVER override) and takes the shared config's `webServer`,
 * which runs `npm run build && npm run preview`. A config with a `webServer`
 * of its own is not that: the smoke-suite template's serves `vite dev` on
 * REDDOOR_SMOKE_PORT whatever the gate server is, and builds nothing. Nor is a
 * `test:smoke` that names a config of its own: which one it loads is not read here.
 */
async function suiteBuildsSite(sitePath: string, suite: string): Promise<boolean> {
  if (/\s(?:-c|--config\b)/.test(suite)) return false;
  const fromEnv = process.env.REDDOOR_GATE_SERVER;
  const gate =
    fromEnv === "preview" || fromEnv === "dev"
      ? fromEnv
      : (await readSiteConfig(sitePath)).gateServer;
  if (gate !== "preview") return false;
  for (const name of PLAYWRIGHT_CONFIGS) {
    const config = await readTextIfExists(join(sitePath, name));
    if (config === null) continue;
    return config.includes("configs/playwright-a11y") && !config.includes("webServer");
  }
  return false;
}

/** Playwright's own words when the suite's server command exited before any test ran. */
const SERVER_EXITED = /Process from config\.webServer (?:was not able to start|exited early)/;

/** The suite's server command is `build && preview`. Only vite's own build error says the
 *  build half failed; a preview that crashes, or answers 500 until Playwright gives up, is
 *  a site that built and cannot be served, which is the suite's verdict. So is a build
 *  step of the site's own that fails around vite, or a build that hangs: Playwright prints
 *  the same lines for those as for a bad preview. */
function serverBuildFailed(output: string): boolean {
  return SERVER_EXITED.test(output) && output.includes("error during build:");
}

async function hasNodeModules(sitePath: string): Promise<boolean> {
  try {
    await access(join(sitePath, "node_modules"));
    return true;
  } catch {
    return false;
  }
}

/**
 * Run a site's own `pnpm test:smoke` suite in its checkout and reduce the exit
 * code to a verdict. Clone-based: the CLI (`prepareFleetSites`) has already put a
 * real checkout at `site.path` (smoke is NOT in CHECKOUT_FREE_AUDITS). Reuses the
 * a11y harness treatment: a {@link SMOKE_TIMEOUT_MS} budget (Playwright cold-boots the
 * dev server + installs chromium) and a freshly-allocated free port passed as REDDOOR_SMOKE_PORT
 * so the site's smoke playwright config can bind `--port <n> --strictPort` and stay
 * immune to a zombie-vite squatting 5173 (see free-port.ts).
 *
 * A site that hasn't adopted `test:smoke` yet (no script, or no package.json) →
 * skip (R3.2), marked not applicable; `pnpm` itself being unavailable is also a
 * skip, but an unmeasured one (#1611), since the site has a suite. exit 0 → pass;
 * non-zero → fail (only reached once the suite is known to exist). A skip never
 * carries details, so the write-back preserves the prior verdict.
 *
 * A suite that exceeds the budget is a THIRD outcome: it produced no verdict at all,
 * so it is reported as {@link SMOKE_UNMEASURED_PREFIX} and likewise carries no details.
 * So is a port still taken after every attempt (#1658): the suite never started.
 * That keeps the prior value (right — nothing was learned) while letting
 * fleet-smoke.yml red the run, which is what the write-back gate alone cannot do.
 */
export async function smokeAudit(ctx: AuditContext): Promise<AuditResult> {
  const spawn = ctx.spawn ?? defaultSpawn;
  const site = ctx.site;
  const label = siteLabel(site);
  const now = ctx.now ?? new Date();
  const checkedAt = now.toISOString();

  const script = await smokeScriptState(site.path);
  if (script === "no") {
    return {
      audit: "smoke",
      site: label,
      status: "skip",
      summary: "no test:smoke script",
      notApplicable: true,
    };
  }
  if (typeof script === "string") {
    return { audit: "smoke", site: label, status: "skip", summary: `smoke: ${script}` };
  }

  // The nightly fleet producer runs against FRESH clones (cloneIfNeeded does a
  // bare `git clone`, no install), so the site's own playwright/vite aren't on
  // PATH yet — without this, `pnpm test:smoke` exits non-zero and we'd persist a
  // FALSE Smoke OK=fail. Install only when node_modules is absent (a local
  // already-installed checkout is untouched). Any install failure → skip (NO
  // details), so the write-back preserves the prior verdict rather than
  // recording a false fail. Mirrors deps-outdated.ts.
  if (!(await hasNodeModules(site.path))) {
    let install;
    try {
      install = await spawn("pnpm", ["install", "--frozen-lockfile"], {
        cwd: site.path,
        timeoutMs: 5 * 60_000,
      });
    } catch (err) {
      const e = err as NodeJS.ErrnoException;
      if (e.code === "ENOENT" || /ENOENT/.test(String(err))) {
        return { audit: "smoke", site: label, status: "skip", summary: "pnpm not available" };
      }
      throw err;
    }
    if (install.code !== 0) {
      // Lockfile drift shouldn't red a site — retry unfrozen once (the clone is
      // ephemeral, so a rewritten lockfile is harmless). Still failing → skip.
      const retry = await spawn("pnpm", ["install"], { cwd: site.path, timeoutMs: 5 * 60_000 });
      if (retry.code !== 0) {
        return {
          audit: "smoke",
          site: label,
          status: "skip",
          summary: `smoke: pnpm install failed (exit ${retry.code}) — deps unavailable`,
        };
      }
    }
  }

  // `playwright.config.ts` resolves `tsconfig.json`, which extends the GENERATED
  // `./.svelte-kit/tsconfig.json`. A fresh clone has no such file, and no fleet
  // repo carries a `prepare` script to write one, so Playwright aborted while
  // loading its own config — before a single test ran:
  //
  //   Error: Failed to load tsconfig file at <site>/tsconfig.json:
  //   Failed to resolve "extends" path "./.svelte-kit/tsconfig.json"
  //
  // That silently failed 9 of 11 live sites (found 2026-07-31). It stayed hidden
  // because fleet-smoke.yml gates on FLEET_WRITE_SUMMARY, which counts rows
  // WRITTEN, not rows passing — a failing site is still written, so the workflow
  // reported success.
  //
  // Fixing it here rather than per-repo: one change covers every site, and
  // AUTONOMY.md makes multi-repo mutations a human-reviewed operation. `sync` is
  // idempotent and fast, so run it unconditionally instead of probing for the
  // file. Best-effort by design — a non-SvelteKit site or a missing binary must
  // never downgrade a working suite; let the suite itself be the verdict.
  try {
    await spawn("pnpm", ["exec", "svelte-kit", "sync"], {
      cwd: site.path,
      timeoutMs: 60_000,
    });
  } catch {
    // ENOENT (no pnpm) or a spawn failure — the `test:smoke` call below reports
    // the real outcome, including its own ENOENT skip.
  }

  // The site's own CI builds before it runs this suite, and a spec may read that
  // build: `slice-simulator.spec`'s "the built client" block skips without one
  // only when `CI` is unset, and Actions sets it here, so on the 7 sites that
  // carry it the suite failed every night with "CI must build before the smoke
  // suite" (#1777). Build the same way, so the suite measures what it measures
  // in the site's CI. A build that fails or wedges is no verdict on the suite,
  // and no details means the write-back keeps the prior value; the site's own
  // CI and Netlify are where a broken build is a finding.
  //
  // Only when `CI` is set, which is the spec's own condition: without it the
  // block skips itself, so a build buys nothing, and a local `reddoor-maint
  // audit` runs a11y beside smoke on the same checkout, whose build (with its
  // fixtures flag) would race this one into one `.svelte-kit/output` (review).
  //
  // Not when the suite's own server makes that build (#1801).
  const serverBuilds =
    script.build && !!process.env.CI && (await suiteBuildsSite(site.path, script.suite));
  if (script.build && process.env.CI && !serverBuilds) {
    let build;
    try {
      build = await spawn("pnpm", ["build"], { cwd: site.path, timeoutMs: SMOKE_BUILD_TIMEOUT_MS });
    } catch (err) {
      const e = err as NodeJS.ErrnoException;
      if (e.code === "ENOENT" || /ENOENT/.test(String(err))) {
        return { audit: "smoke", site: label, status: "skip", summary: "pnpm not available" };
      }
      if (!isSpawnTimeout(err)) throw err;
      build = null;
    }
    if (build === null || build.code !== 0) {
      const why =
        build === null
          ? `exceeded its ${Math.round(SMOKE_BUILD_TIMEOUT_MS / 60_000)}m budget`
          : `failed (exit ${build.code}) — ${buildFailureTail(build.stdout, build.stderr)}`;
      return {
        audit: "smoke",
        site: label,
        status: "fail",
        summary: `${SMOKE_UNMEASURED_PREFIX} — \`pnpm build\` ${why}; the suite needs the build its CI makes, so it did not run; prior stored value preserved`,
      };
    }
  }

  // A port taken between the pick and the site's `--strictPort` bind is retried
  // on a fresh one (P1-27); any other failure is the suite's verdict. The last
  // port tried is kept so a collision that outlasts every attempt can be named.
  let raw;
  let lastPort = 0;
  try {
    raw = await withPortRetry(
      1,
      ([port]) => {
        lastPort = port!;
        return spawn("pnpm", ["test:smoke"], {
          cwd: site.path,
          env: { ...process.env, REDDOOR_SMOKE_PORT: String(port) },
          // Playwright on a cold tree installs chromium, boots the site's dev server,
          // and runs the smoke specs — the shared 30s default starves it (mirrors a11y).
          timeoutMs: SMOKE_TIMEOUT_MS,
        });
      },
      (result, [port]) => result.code !== 0 && portInUse(spawnOutput(result), port!),
    );
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    if (e.code === "ENOENT" || /ENOENT/.test(String(err))) {
      return { audit: "smoke", site: label, status: "skip", summary: "pnpm not available" };
    }
    // A timeout is not a verdict. Rethrowing sent it to runOneAudit's catch-all,
    // which stringified it into `smoke: unexpected error — Error: spawn timeout…`:
    // technically a `fail`, carrying no details, so the write-back preserved the
    // prior verdict — and therefore kept showing GREEN for a site that had not been
    // measured in days, while the workflow (gated on write-back) exited 0. Name it
    // instead, and leave `details` unset so the write-back behavior is unchanged.
    if (isSpawnTimeout(err)) {
      const minutes = Math.round(SMOKE_TIMEOUT_MS / 60_000);
      return {
        audit: "smoke",
        site: label,
        status: "fail",
        summary: `${SMOKE_UNMEASURED_PREFIX} — \`pnpm test:smoke\` exceeded its ${minutes}m budget; no verdict, prior stored value preserved`,
      };
    }
    throw err;
  }

  // Still colliding after the last attempt: the suite never started, so this is no
  // verdict about the site (#1658). Like a timeout, it carries no details, so the
  // write-back keeps the prior value and fleet-smoke.yml counts it as never measured.
  if (raw.code !== 0 && portInUse(spawnOutput(raw), lastPort)) {
    return {
      audit: "smoke",
      site: label,
      status: "fail",
      summary: `${SMOKE_UNMEASURED_PREFIX} — port ${lastPort} was already in use on all ${PORT_ATTEMPTS} attempts; no verdict, prior stored value preserved`,
    };
  }

  // The build moved into the suite's server, so a build that fails there is still no
  // verdict on the suite, as when the audit makes it.
  if (serverBuilds && raw.code !== 0 && serverBuildFailed(spawnOutput(raw))) {
    return {
      audit: "smoke",
      site: label,
      status: "fail",
      summary: `${SMOKE_UNMEASURED_PREFIX} — the build the suite's server makes failed — ${buildFailureTail(raw.stdout, raw.stderr)}; prior stored value preserved`,
    };
  }

  if (raw.code === 0) {
    return {
      audit: "smoke",
      site: label,
      status: "pass",
      summary: "smoke: suite green",
      details: { ok: "pass", checkedAt } satisfies SmokeDetails,
    };
  }
  return {
    audit: "smoke",
    site: label,
    status: "fail",
    summary: `smoke: suite failed (exit ${raw.code}) — ${summarizeSmokeFailure(raw.stdout, raw.stderr)}`,
    details: { ok: "fail", checkedAt } satisfies SmokeDetails,
  };
}
