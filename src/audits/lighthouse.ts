import { writeFile, mkdtemp, rm, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { AuditResult, Site } from "../types.js";
import { siteLabel } from "../util/site.js";
import { lighthouseConfig } from "../configs/lighthouse.js";
import { viteHasCommandLock } from "../util/vite-lock.js";
import { defaultSpawn } from "./util/spawn.js";
import type { SpawnFn, SpawnResult } from "./util/spawn.js";
import type { AuditContext } from "./util/inject.js";
import { readSiteConfig } from "./util/site-config.js";
import { withFreePort } from "../util/free-port.js";
import { portInUse, spawnOutput, withPortRetry } from "../util/port-retry.js";
import { readJsonIfExists } from "../util/fs.js";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { selfDependencyRange } from "../util/self-version.js";
import { LIGHTHOUSE_BLOCKED_URLS } from "../util/analytics-block.js";

/** The range this package's own package.json declares for @lhci/cli, read at
 *  load so it cannot drift from the one Renovate bumps (P1-155: a hand-written
 *  "^0.16.0" here sent every run to npx once 0.17 was installed). The npx
 *  fallback names it, so a machine without the package installed still runs
 *  this version. Empty when package.json cannot be read; `lhciInvocation`
 *  then refuses to run. */
export const LHCI_VERSION: string = selfDependencyRange(import.meta.url, "@lhci/cli") ?? "";

/** Does `version` satisfy the caret range `range` (`^X.Y.Z`), as npm reads it?
 *  `^0.Y.Z` allows only 0.Y.*, at or above Z; `^X.Y.Z` with X > 0 allows X.*.*
 *  at or above Y.Z. A prerelease or an unreadable version never satisfies. Only
 *  the caret form a pin here uses; no semver dependency for one comparison. */
export function satisfiesCaret(version: string | undefined, range: string): boolean {
  const parse = (v: string) => /^(\d+)\.(\d+)\.(\d+)$/.exec(v)?.slice(1).map(Number);
  const want = range.startsWith("^") ? parse(range.slice(1)) : undefined;
  const have = version ? parse(version) : undefined;
  if (!want || !have) return false;
  const [wMaj, wMin, wPat] = want as [number, number, number];
  const [hMaj, hMin, hPat] = have as [number, number, number];
  if (hMaj !== wMaj) return false;
  if (wMaj === 0) return hMin === wMin && hPat >= wPat;
  return hMin > wMin || (hMin === wMin && hPat >= wPat);
}

/** The command that runs lhci. `REDDOOR_LHCI_BIN`, when set, is run directly
 *  and wins: it is the seam a test uses to supply a fake lhci, now that a bare
 *  `npx` on PATH is no longer what runs. Otherwise prefers the @lhci/cli this package resolves,
 *  run under node: `npx @lhci/cli` runs whatever the npm cache holds, which is
 *  not the version the repo pins. Falls back to npx pinned to `range`
 *  (LHCI_VERSION unless a test passes another) when the package is not
 *  installed, or resolves outside it (a fleet site's own older copy). Throws
 *  when `range` is empty: package.json could not be read. Throws when `range`
 *  is not a caret range (`^X.Y.Z`): `satisfiesCaret` reads only that form, so
 *  any other pin would never match the installed copy and every run would go
 *  to npx without a word. */
export function lhciInvocation(
  configPath: string,
  resolve: (id: string) => string = (id) => createRequire(import.meta.url).resolve(id),
  env: NodeJS.ProcessEnv = process.env,
  range: string = LHCI_VERSION,
): { cmd: string; args: string[] } {
  const tail = ["autorun", `--config=${configPath}`];
  if (env.REDDOOR_LHCI_BIN) return { cmd: env.REDDOOR_LHCI_BIN, args: tail };
  if (!range)
    throw new Error(
      "no @lhci/cli range: @reddoorla/maintenance's package.json could not be read or declares none, so which lhci to run is unknown",
    );
  if (!/^\^\d+\.\d+\.\d+$/.test(range))
    throw new Error(
      `@lhci/cli range "${range}" is not a caret range: the pin must be a caret range (^X.Y.Z), because the installed copy can never satisfy any other form and every run would silently go to npx`,
    );
  try {
    const pkgPath = resolve("@lhci/cli/package.json");
    const pkg = JSON.parse(readFileSync(pkgPath, "utf-8")) as {
      version?: string;
      bin?: string | Record<string, string>;
    };
    const bin = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.lhci;
    // On a fleet site this resolves the site's own @lhci/cli (onboarding pins
    // an older range), so a copy outside the pin is passed over for the npx.
    if (bin && satisfiesCaret(pkg.version, range))
      return { cmd: process.execPath, args: [join(dirname(pkgPath), bin), ...tail] };
  } catch {
    // Not installed here: fall through to the pinned npx.
  }
  return { cmd: "npx", args: ["--yes", `@lhci/cli@${range}`, ...tail] };
}

type ManifestEntry = {
  url: string;
  summary: Record<string, number>;
  failing: Array<{ category: string; id: string; weight: number; errored: boolean }>;
  htmlPath?: string;
  jsonPath?: string;
};

export type FailingAudit = {
  category: string;
  id: string;
  weight: number;
  runs: number;
  of: number;
  errored: boolean;
};

type AssertionResult = {
  name: string;
  actual: number;
  expected: number;
  operator: string;
  passed: boolean;
  level: "warn" | "error";
  auditProperty?: string;
  auditId?: string;
};

type NormalizedLhciResult = {
  summary: Record<string, number>;
  assertionsFailed: number;
  assertions: Array<{
    category: string;
    level: "warn" | "error";
    message: string;
    actual: number | null;
    expected: number;
  }>;
  failingAudits: FailingAudit[];
  assertionsRead: boolean;
  /** When the lhci run started: the write-back stamps the scores with it, so a sweep that
   *  writes at its end cannot pass off an older measurement as a newer one (#1886). */
  checkedAt: string;
};

type LhrFile = {
  requestedUrl: string;
  finalUrl?: string;
  categories: Record<
    string,
    { score: number | null; auditRefs?: Array<{ id: string; weight: number }> }
  >;
  audits?: Record<string, { score: number | null; scoreDisplayMode?: string }>;
};

function failingAuditsOf(lhr: LhrFile): ManifestEntry["failing"] {
  const out: ManifestEntry["failing"] = [];
  for (const [category, c] of Object.entries(lhr.categories)) {
    for (const ref of c?.auditRefs ?? []) {
      if (!(ref.weight > 0)) continue;
      const audit = lhr.audits?.[ref.id];
      const errored = audit?.scoreDisplayMode === "error";
      if (errored || (typeof audit?.score === "number" && audit.score < 1)) {
        out.push({ category, id: ref.id, weight: ref.weight, errored });
      }
    }
  }
  return out;
}

function failingAuditsFor(categories: Set<string>, entries: ManifestEntry[]): FailingAudit[] {
  const byKey = new Map<string, FailingAudit>();
  for (const e of entries) {
    for (const f of e.failing) {
      if (!categories.has(f.category)) continue;
      const key = `${f.category}/${f.id}`;
      const prior = byKey.get(key);
      if (prior) {
        prior.runs += 1;
        prior.errored ||= f.errored;
      } else byKey.set(key, { ...f, runs: 1, of: entries.length });
    }
  }
  return [...byKey.values()].sort(
    (a, b) =>
      a.category.localeCompare(b.category) ||
      b.weight - a.weight ||
      b.runs - a.runs ||
      a.id.localeCompare(b.id),
  );
}

/**
 * Build manifest-equivalent entries by scanning the `.lighthouseci/` dir
 * for `lhr-*.json` files written by `lhci collect`. We used to read
 * `manifest.json` directly, but lhci 0.15+ no longer writes it — the
 * audit would silently return "no manifest written" against a perfectly
 * healthy run. Reproduced on caltex 2026-05-28 (0.10.5 dogfood).
 */
async function readLhrEntries(resultsDir: string): Promise<ManifestEntry[]> {
  const files = await readdir(resultsDir).catch(() => [] as string[]);
  const entries: ManifestEntry[] = [];
  for (const f of files) {
    if (!f.startsWith("lhr-") || !f.endsWith(".json")) continue;
    const lhr = await readJsonIfExists<LhrFile>(join(resultsDir, f));
    if (!lhr || !lhr.categories) continue;
    const summary: Record<string, number> = {};
    for (const [k, v] of Object.entries(lhr.categories)) {
      if (typeof v?.score === "number") summary[k] = v.score;
    }
    entries.push({ url: lhr.requestedUrl, summary, failing: failingAuditsOf(lhr) });
  }
  return entries;
}

/** Average each category over the runs that carry it, but keep it only when
 *  more than half of the runs that finished carry it. A category on one run of three is that
 *  run's word, and one flaky run should not stand as the score; dropping it
 *  leaves it missing, so the write-back clears the cell as it does when every
 *  run lacks it. Two good runs of three still average (majority, so one flaky
 *  run does not throw away two good ones). */
function averageSummaries(entries: ManifestEntry[]): Record<string, number> {
  if (entries.length === 0) return {};
  const sums: Record<string, number> = {};
  const counts: Record<string, number> = {};
  for (const e of entries) {
    for (const [k, v] of Object.entries(e.summary ?? {})) {
      if (typeof v !== "number") continue;
      sums[k] = (sums[k] ?? 0) + v;
      counts[k] = (counts[k] ?? 0) + 1;
    }
  }
  const out: Record<string, number> = {};
  for (const k of Object.keys(sums)) {
    const total = sums[k] ?? 0;
    const count = counts[k] ?? 1;
    if (count * 2 <= entries.length) continue;
    out[k] = total / count;
  }
  return out;
}

/** The categories some runs carry and {@link averageSummaries} dropped. lhci's own
 *  assertion passes on the one run that has a number, so the summary has to name them. */
function minorityCategories(entries: ManifestEntry[], kept: Record<string, number>): string[] {
  const seen = entries.flatMap((e) =>
    Object.entries(e.summary ?? {}).flatMap(([k, v]) => (typeof v === "number" ? [k] : [])),
  );
  return [...new Set(seen)].filter((k) => !(k in kept));
}

function categoryFromAssertion(a: AssertionResult): string {
  if (a.auditId === "categories" && a.auditProperty) return a.auditProperty;
  const colonIdx = a.name.indexOf(":");
  return colonIdx >= 0 ? a.name.slice(colonIdx + 1) : a.name;
}

function messageForAssertion(a: AssertionResult): string {
  // `a.actual` is parsed from external lhci/Lighthouse JSON; a malformed or
  // missing value (not a number) would make `.toFixed` throw and crash the whole
  // audit. Guard it and fall back to a readable string instead.
  const actual = typeof a.actual === "number" ? a.actual.toFixed(2) : "n/a";
  const subject =
    a.auditId === "categories" && a.auditProperty
      ? `categories:${a.auditProperty} ${a.name}`
      : a.name;
  return `${subject} ${a.operator} ${a.expected} (actual: ${actual})`;
}

function describeLhciFailure(raw: SpawnResult): string {
  const output = `${raw.stdout}\n${raw.stderr}`;
  const rootRefusal = /(Running as root without --no-sandbox is not supported\.?)/.exec(
    output,
  )?.[1];
  if (rootRefusal) return rootRefusal;
  const runtime = /^Runtime error encountered: (.+)$/m.exec(output)?.[1]?.trim();
  if (runtime) return runtime.slice(0, 200);
  const healthcheck = [...output.matchAll(/^❌\s+(.+)$/gm)].map((m) => m[1]!.trim());
  if (healthcheck.length > 0) return healthcheck.join(" / ").slice(0, 200);
  return raw.stderr
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !/\bnpm warn\b/i.test(line))
    .join(" / ")
    .slice(0, 200);
}

function chromeFlags(): string | undefined {
  return process.getuid?.() === 0 ? "--no-sandbox" : undefined;
}

function withChromeFlags<T extends object>(settings: T): T & { chromeFlags?: string } {
  const flags = chromeFlags();
  return flags ? { ...settings, chromeFlags: flags } : settings;
}

/** Shared tail: scan `.lighthouseci/` for lhr-*.json + assertion-results.json and
 *  build the AuditResult. Identical for the checkout and deployed paths. */
async function parseLhciResults(
  resultsDir: string,
  label: string,
  raw: SpawnResult,
  checkedAt: string,
): Promise<AuditResult> {
  const manifest = await readLhrEntries(resultsDir);

  if (manifest.length === 0) {
    const detail = describeLhciFailure(raw);
    return {
      audit: "lighthouse",
      site: label,
      status: "fail",
      summary: `lighthouse: no lhr-*.json written (exit ${raw.code})${detail ? ` — ${detail}` : ""}`,
    };
  }

  const assertionFile = await readJsonIfExists<AssertionResult[]>(
    join(resultsDir, "assertion-results.json"),
  );
  const assertionResults = Array.isArray(assertionFile) ? assertionFile : [];

  const failed = assertionResults.filter((a) => !a.passed);
  const assertions = failed.map((a) => ({
    category: categoryFromAssertion(a),
    level: a.level,
    message: messageForAssertion(a),
    actual: typeof a.actual === "number" ? a.actual : null,
    expected: a.expected,
  }));
  const failingAudits = failingAuditsFor(
    new Set(
      failed
        .filter((a) => a.auditId === "categories" || a.name.startsWith("categories:"))
        .map(categoryFromAssertion),
    ),
    manifest,
  );

  const anyError = assertions.some((a) => a.level === "error");
  const anyWarn = assertions.some((a) => a.level === "warn");
  const unasserted = !Array.isArray(assertionFile) && raw.code !== 0;
  const scores = averageSummaries(manifest);
  const dropped = minorityCategories(manifest, scores);
  const status: AuditResult["status"] = anyError
    ? "fail"
    : anyWarn || unasserted || dropped.length > 0
      ? "warn"
      : "pass";

  const normalized: NormalizedLhciResult = {
    summary: scores,
    assertionsFailed: failed.length,
    assertions,
    failingAudits,
    assertionsRead: Array.isArray(assertionFile),
    checkedAt,
  };

  const named = failingAudits
    .map((f) => `${f.category}/${f.id} (${f.runs}/${f.of}${f.errored ? ", errored" : ""})`)
    .join(", ");
  const unmeasured =
    dropped.length > 0 ? `${dropped.join(", ")} not measured on half or more of the runs` : "";
  const summary = unasserted
    ? `lighthouse: no assertion results (exit ${raw.code}) — scores from ${manifest.length} run(s) were not checked`
    : status === "pass"
      ? "lighthouse: all categories passing"
      : failed.length === 0
        ? `lighthouse: ${unmeasured}`
        : `lighthouse: ${failed.length} assertion(s) failed${named ? ` — ${named}` : ""}${unmeasured ? `; ${unmeasured}` : ""}`;

  return { audit: "lighthouse", site: label, status, summary, details: normalized };
}

/** Checkout mode (unchanged behavior): boot the site's vite dev server on a
 *  pinned free port and audit the local fixtures/override URL. */
async function checkoutLighthouse(spawn: SpawnFn, site: Site, label: string): Promise<AuditResult> {
  const siteCfg = await readSiteConfig(site.path);
  const baseUrl = siteCfg.lighthouseUrl ?? lighthouseConfig.ci.collect.url[0];
  const resultsDir = join(site.path, ".lighthouseci");
  // Allocate a free port + force vite to `--strictPort` so the spawned dev
  // server either binds the port we picked or fails loudly (caltex 2026-05-28
  // zombie-vite incident). A port taken between the pick and the bind is
  // retried on a fresh one (P1-27).
  const { result } = await withPortRetry(
    1,
    async ([port]) => runCheckoutLhci(spawn, site, label, baseUrl, resultsDir, port!),
    ({ raw }, [port]) => raw !== undefined && raw.code !== 0 && portInUse(spawnOutput(raw), port!),
  );
  return result;
}

async function runCheckoutLhci(
  spawn: SpawnFn,
  site: Site,
  label: string,
  baseUrl: string,
  resultsDir: string,
  port: number,
): Promise<{ result: AuditResult; raw?: SpawnResult }> {
  const resolvedConfig = {
    ...lighthouseConfig,
    ci: {
      ...lighthouseConfig.ci,
      collect: {
        ...lighthouseConfig.ci.collect,
        url: [withFreePort(baseUrl, port)],
        settings: withChromeFlags(lighthouseConfig.ci.collect.settings),
        // vite 8.4's per-project command lock (#2312): the flag keeps this
        // server alive beside the a11y audit's or the smoke gate's.
        startServerCommand: `npm run vite:dev -- --port ${port} --strictPort${viteHasCommandLock(site.path) ? " --bypass-lock" : ""}`,
      },
    },
  };

  const configDir = await mkdtemp(join(tmpdir(), "reddoor-lhci-"));
  const configPath = join(configDir, "lighthouserc.json");
  await writeFile(configPath, JSON.stringify(resolvedConfig), "utf-8");

  await rm(resultsDir, { recursive: true, force: true });

  let raw: SpawnResult;
  const checkedAt = new Date().toISOString();
  try {
    const lhci = lhciInvocation(configPath);
    raw = await spawn(lhci.cmd, lhci.args, {
      cwd: site.path,
      timeoutMs: 5 * 60_000,
    });
  } catch (err) {
    await rm(configDir, { recursive: true, force: true });
    const e = err as NodeJS.ErrnoException;
    if (e.code === "ENOENT" || /ENOENT/.test(String(err))) {
      return {
        result: {
          audit: "lighthouse",
          site: label,
          status: "skip",
          summary: "npx/@lhci/cli not available",
        },
      };
    }
    throw err;
  }
  await rm(configDir, { recursive: true, force: true });

  return { result: await parseLhciResults(resultsDir, label, raw, checkedAt), raw };
}

/** Deployed mode: audit a production URL directly — no checkout, no dev server.
 *  Runs in a throwaway tmp cwd; uploads to the filesystem so fleet runs never
 *  push 200 public reports to temporary-public-storage. */
async function deployedLighthouse(
  spawn: SpawnFn,
  deployedUrl: string,
  label: string,
): Promise<AuditResult> {
  const workDir = await mkdtemp(join(tmpdir(), "reddoor-lh-deployed-"));
  const resolvedConfig = {
    ci: {
      // Deliberately NOT spread from lighthouseConfig.ci.collect: deployed mode
      // must omit startServerCommand and the dev-server settings entirely.
      collect: {
        url: [deployedUrl],
        // 3 runs to damp Lighthouse's run-to-run variance; parseLhciResults
        // averages the lhr files. (Median is a tracked future refinement.)
        numberOfRuns: 3,
        // Use devtools (applied) throttling instead of the desktop preset's
        // default `simulate` (Lantern). Lantern estimates LCP from the
        // dependency graph and can't model an LCP element revealed by a
        // JS-load opacity fade (e.g. gallerysonder's GridImage): on a fast
        // observed load it finds no LCP node and throws NO_LCP, nulling the
        // perf score, which the cockpit then coerces to a misleading 0.
        // devtools reads the real LCP paint event from the throttled trace
        // instead. Trade-off: slightly noisier run-to-run, damped by the
        // numberOfRuns:3 average above.
        settings: withChromeFlags({
          preset: "desktop",
          throttlingMethod: "devtools",
          skipAudits: ["uses-http2"],
          blockedUrlPatterns: LIGHTHOUSE_BLOCKED_URLS,
        }),
      },
      assert: lighthouseConfig.ci.assert,
      upload: { target: "filesystem", outputDir: join(workDir, "lhci-report") },
    },
  };

  const configPath = join(workDir, "lighthouserc.json");
  await writeFile(configPath, JSON.stringify(resolvedConfig), "utf-8");

  const resultsDir = join(workDir, ".lighthouseci");

  let raw: SpawnResult;
  const checkedAt = new Date().toISOString();
  try {
    const lhci = lhciInvocation(configPath);
    raw = await spawn(lhci.cmd, lhci.args, {
      cwd: workDir,
      // 3 serial cold runs of a slow deployed site (lhci's own maxWaitForLoad
      // ~45-60s each) + first-use Chrome download can plausibly exceed 3 min →
      // SIGTERM → no lhr-*.json → spurious "no scores". Match the 5-min budget
      // the checkout path already gives (erp-industrials nightly flake,
      // morning-brief 2026-06-10 MEDIUM-F).
      timeoutMs: 5 * 60_000,
    });
  } catch (err) {
    await rm(workDir, { recursive: true, force: true });
    const e = err as NodeJS.ErrnoException;
    if (e.code === "ENOENT" || /ENOENT/.test(String(err))) {
      return {
        audit: "lighthouse",
        site: label,
        status: "skip",
        summary: "npx/@lhci/cli not available",
      };
    }
    throw err;
  }

  try {
    return await parseLhciResults(resultsDir, label, raw, checkedAt);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

export async function lighthouseAudit(ctx: AuditContext): Promise<AuditResult> {
  const spawn = ctx.spawn ?? defaultSpawn;
  const site = ctx.site;
  const label = siteLabel(site);

  return site.deployedUrl
    ? deployedLighthouse(spawn, site.deployedUrl, label)
    : checkoutLighthouse(spawn, site, label);
}
