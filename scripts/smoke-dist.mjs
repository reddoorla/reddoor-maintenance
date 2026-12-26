#!/usr/bin/env node
// Smoke gate for built artifacts. Runs AFTER `pnpm build` and catches the
// class of bugs that surface only in dist context — silent drift where
// vitest passes against source but consumers break against dist.
//
// Bugs this gate would have caught:
//   - 0.10.0: selfPackageVersion "two levels up" shortcut returned "0.0.0"
//             from dist/index.js (1 dir deep, not 2) → consumers pinned ^0.0.0
//   - 0.10.1: loadBundledImages ENOENT — src-relative path didn't follow the
//             bundle into dist/cli/bin.js
//   - missing re-exports on dist/index.js
//   - CLI subcommand dynamic-import paths broken by bundling

import { execFile, execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { promisify } from "node:util";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..");
const distIndex = resolve(repoRoot, "dist/index.js");
const distBin = resolve(repoRoot, "dist/cli/bin.js");
const pkgVersion = JSON.parse(readFileSync(resolve(repoRoot, "package.json"), "utf-8")).version;
const distUrl = pathToFileURL(distIndex).toString();

const failures = [];

async function check(name, fn) {
  try {
    await fn();
    process.stdout.write(`  ✓ ${name}\n`);
  } catch (e) {
    failures.push({ name, error: e });
    process.stdout.write(`  ✗ ${name} — ${e.message}\n`);
  }
}

// The consumer-facing entries (CLI bin + ./forms + ./configs/*) must never
// statically import a "central-only" devDep (mjml, resend, the libSQL/Kysely
// stack, …) — a consuming fleet site never installs those, so an eager import
// would crash it at load. We verify this by LOADING each entry under a Node
// resolution hook that makes those 10 packages unresolvable
// (scripts/central-dep-blocker.mjs), reproducing a consumer's install exactly.
// This replaces an earlier source-scanning regex that silently missed esbuild's
// multi-line imports and so passed vacuously.
const blockerBootstrap = pathToFileURL(resolve(here, "register-central-dep-blocker.mjs")).href;

// Spawn `node --import <blocker> …`; throws (non-zero exit) iff the loaded code's
// real import graph reaches a blocked central-only dep. stderr carries the
// blocker's message for the failure report.
function loadUnderBlocker(nodeArgs) {
  execFileSync(process.execPath, ["--import", blockerBootstrap, ...nodeArgs], {
    encoding: "utf-8",
    stdio: ["ignore", "ignore", "pipe"],
  });
}

process.stdout.write(`smoke-dist (${pkgVersion}):\n`);

await check("dist/index.js exists", () => {
  if (!existsSync(distIndex)) throw new Error(`missing: ${distIndex} (run 'pnpm build')`);
});

await check("dist/cli/bin.js exists", () => {
  if (!existsSync(distBin)) throw new Error(`missing: ${distBin} (run 'pnpm build')`);
});

// Prove the blocker actually blocks before trusting the green checks below:
// loading a central-only dep under it MUST fail. Without this self-test, an
// inert hook would make every entry "pass" vacuously — the failure mode of the
// regex gate this replaced.
await check("central-dep blocker is active (negative self-test)", () => {
  let threw = false;
  try {
    loadUnderBlocker(["--input-type=module", "-e", 'await import("mjml")']);
  } catch {
    threw = true;
  }
  if (!threw) {
    throw new Error(
      'the blocker did not reject `import "mjml"` — the guard is inert and would not catch ' +
        "a real leak. Check scripts/central-dep-blocker.mjs and its registration.",
    );
  }
});

// Every entry a consuming fleet site can load — the CLI bin (run as
// `reddoor-maint audit --only a11y` in CI) and the `./forms` + `./configs/*`
// subpath exports — must LOAD with the central-only deps made unresolvable, i.e.
// its real static import graph never reaches one. (The kitchen-sink `.` entry is
// exempt: it deliberately re-exports the report/audit/dashboard surface and is
// used only inside this repo, never by the fleet.)
await check("cli/bin.js loads with central-only deps blocked (lazy command loading holds)", () => {
  try {
    loadUnderBlocker([distBin, "--version"]);
  } catch (e) {
    throw new Error(
      `bin.js failed to load with the central-only deps blocked — an eager top-level import ` +
        `crept back into the CLI startup graph, so a consumer's \`reddoor-maint audit\` would ` +
        `crash. Make the offending command load LAZILY. Blocker output: ${e.stderr ?? e.message}`,
      { cause: e },
    );
  }
});

const subpathEntries = {
  "forms/index.js": resolve(repoRoot, "dist/forms/index.js"),
  "client/index.js": resolve(repoRoot, "dist/client/index.js"),
  "images/index.js": resolve(repoRoot, "dist/images/index.js"),
  "configs/lighthouse.js": resolve(repoRoot, "dist/configs/lighthouse.js"),
  "configs/eslint.js": resolve(repoRoot, "dist/configs/eslint.js"),
  "configs/prettier.js": resolve(repoRoot, "dist/configs/prettier.js"),
  "configs/playwright-a11y.js": resolve(repoRoot, "dist/configs/playwright-a11y.js"),
  "configs/svelte.js": resolve(repoRoot, "dist/configs/svelte.js"),
  "smoke/index.js": resolve(repoRoot, "dist/smoke/index.js"),
  "video-pipeline/index.js": resolve(repoRoot, "dist/video-pipeline/index.js"),
};

for (const [label, entry] of Object.entries(subpathEntries)) {
  await check(`${label} loads with central-only deps blocked`, () => {
    const url = pathToFileURL(entry).href;
    try {
      loadUnderBlocker(["--input-type=module", "-e", `await import(${JSON.stringify(url)})`]);
    } catch (e) {
      throw new Error(
        `${label} reaches a central-only dep in its static import graph — a consuming site ` +
          `(which never installs those devDeps) would crash at load. Drop the eager import. ` +
          `Blocker output: ${e.stderr ?? e.message}`,
        { cause: e },
      );
    }
  });
}

// The seed-side slot-text decoder (`@reddoorla/maintenance/blux`) must load with
// the central-only deps blocked and decode an entity exactly once.
await check("blux/index.js loads with central-only deps blocked and decodes &amp; once", () => {
  const url = pathToFileURL(resolve(repoRoot, "dist/blux/index.js")).href;
  try {
    loadUnderBlocker([
      "--input-type=module",
      "-e",
      `const { decodeSlotText: d } = await import(${JSON.stringify(url)});
       if (d("&amp;lt;") !== "&lt;") throw new Error("decodeSlotText: " + d("&amp;lt;"));`,
    ]);
  } catch (e) {
    throw new Error(`blux/index.js failed to load or decode: ${e.stderr ?? e.message}`, {
      cause: e,
    });
  }
});

// The `audit` subcommand is the ONE command a consuming fleet site runs
// (`reddoor-maint audit --only a11y` in CI). bin.js loads it LAZILY, so the
// `bin.js --version` check above never exercises its import graph — a regression
// where audit transitively eager-imports a central-only dep (the libSQL/Kysely
// stack via fleet-events-writer → db/client) slips past bin.js and crashes only on
// the fleet. Load the command entry directly under the blocker to guard that path.
await check("cli/commands/audit.js loads with central-only deps blocked", () => {
  const auditEntry = resolve(repoRoot, "dist/cli/commands/audit.js");
  if (!existsSync(auditEntry)) throw new Error(`missing: ${auditEntry} (run 'pnpm build')`);
  const url = pathToFileURL(auditEntry).href;
  try {
    loadUnderBlocker(["--input-type=module", "-e", `await import(${JSON.stringify(url)})`]);
  } catch (e) {
    throw new Error(
      `audit reaches a central-only dep in its static import graph — a consuming site ` +
        `(which never installs those devDeps) would crash running \`reddoor-maint audit\`. ` +
        `Make the offending import lazy (e.g. dynamic import in db/client). Blocker output: ${e.stderr ?? e.message}`,
      { cause: e },
    );
  }
});

// Loading the audit command is not RUNNING it. The analytics audit is in the
// default set and imports the GA client lazily; before 0.102.0's round-six
// review it imported that client before checking for credentials, so every
// bare `reddoor-maint audit` in a site ended in "analytics: unexpected error"
// while the load check above stayed green. Run it, under the blocker, through
// its default deps, with and without GA credentials. A row with a property
// comes from a JSON inventory; the deployed URL is a closed local port, so the
// only IO is a refused connection.
await check("audit --only analytics runs to a verdict with central-only deps blocked", () => {
  const dir = mkdtempSync(join(tmpdir(), "smoke-analytics-"));
  const site = join(dir, "site");
  mkdirSync(join(site, "src"), { recursive: true });
  writeFileSync(
    join(site, "src", "hooks.client.ts"),
    'initAnalytics({ measurementId: "G-AAAAAAAAAA", productionHost: "127.0.0.1" });\n',
  );
  const inventory = join(dir, "inventory.json");
  writeFileSync(
    inventory,
    JSON.stringify([
      { path: site, name: "smoke", deployedUrl: "http://127.0.0.1:9/", ga4PropertyId: "123456789" },
    ]),
  );
  for (const subject of ["", "smoke@example.invalid"]) {
    const env = { PATH: process.env.PATH ?? "", HOME: dir, GA_SUBJECT: subject };
    let out;
    try {
      out = execFileSync(
        process.execPath,
        [
          "--import",
          blockerBootstrap,
          distBin,
          "audit",
          "--fleet",
          inventory,
          "--workdir",
          join(dir, "work"),
          "--only",
          "analytics",
          "--json",
        ],
        { encoding: "utf-8", env, stdio: ["ignore", "pipe", "pipe"] },
      );
    } catch (e) {
      throw new Error(
        `the analytics audit exited non-zero in a consumer install (GA_SUBJECT=${JSON.stringify(subject)}): ` +
          `${e.stdout ?? ""} ${e.stderr ?? e.message}`,
        { cause: e },
      );
    }
    const results = JSON.parse(out.slice(out.indexOf("[")));
    const r = results.find((x) => x.audit === "analytics");
    if (!r || r.status === "fail" || /unexpected error/.test(r.summary)) {
      throw new Error(
        `analytics did not reach a clean verdict in a consumer install (GA_SUBJECT=${JSON.stringify(subject)}): ` +
          JSON.stringify(r),
      );
    }
  }
});

// `sync-configs` reads a site's renovate.yml with js-yaml (#1607 input 2), and
// tsup leaves every dependency external, dev ones included: had js-yaml stayed
// a devDependency, the build would pass here and the command would crash in a
// consumer's install. Run it the consumer's way, with every devDependency
// unresolvable, on a site whose Renovate job is `if: false`. The self-test
// first proves the blocker refuses a devDependency that resolves without it.
const devDepBlocker = pathToFileURL(resolve(here, "register-dev-dep-blocker.mjs")).href;

await check("dev-dep blocker is active (negative self-test)", () => {
  const probe = ["--input-type=module", "-e", 'await import("happy-dom")'];
  execFileSync(process.execPath, probe, { cwd: repoRoot, stdio: "ignore" });
  let refused = false;
  try {
    execFileSync(process.execPath, ["--import", devDepBlocker, ...probe], {
      cwd: repoRoot,
      encoding: "utf-8",
      stdio: ["ignore", "ignore", "pipe"],
    });
  } catch (e) {
    refused = String(e.stderr).includes("[dev-dep-blocker]");
  }
  if (!refused) throw new Error('the dev-dep blocker did not refuse `import "happy-dom"`');
});

await check("sync-configs --dry flags a disabled Renovate job with devDependencies blocked", () => {
  const site = mkdtempSync(join(tmpdir(), "smoke-renovate-"));
  cpSync(resolve(repoRoot, "tests/fixtures/sync-clean"), site, { recursive: true });
  const git = (...args) => execFileSync("git", args, { cwd: site, stdio: "ignore" });
  const commit = (msg) => {
    git("add", "-A");
    git("-c", "user.name=smoke", "-c", "user.email=smoke@example.invalid", "commit", "-qm", msg);
  };
  const dry = () => {
    try {
      return execFileSync(
        process.execPath,
        ["--import", devDepBlocker, distBin, "sync-configs", "--dry"],
        { cwd: site, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] },
      ).split("\n");
    } catch (e) {
      throw new Error(`sync-configs --dry failed in a consumer install: ${e.stderr ?? e.message}`, {
        cause: e,
      });
    }
  };
  git("init", "-q");
  commit("site");
  const name = site.split("/").at(-1);
  // Baseline: the untouched fixture is clean, so the DRIFT below is the if:'s.
  if (!dry().includes(`CLEAN ${name}`))
    throw new Error("the sync-clean fixture did not read CLEAN");
  const file = join(site, ".github/workflows/renovate.yml");
  writeFileSync(
    file,
    readFileSync(file, "utf-8").replace("  renovate:\n", "  renovate:\n    if: false\n"),
  );
  commit("disable renovate");
  const out = dry();
  const want = `DRIFT ${name} .github/workflows/renovate.yml`;
  if (!out.includes(want)) {
    throw new Error(`expected "${want}" for an if: false Renovate job; got:\n${out.join("\n")}`);
  }
});

await check("CLI --version reports real package.json version", () => {
  const out = execFileSync(process.execPath, [distBin, "--version"], {
    encoding: "utf-8",
  }).trim();
  if (!out.includes(`reddoor-maint/${pkgVersion}`)) {
    throw new Error(`expected 'reddoor-maint/${pkgVersion}' in: ${out}`);
  }
  if (/\/(unknown|0\.0\.0)\b/.test(out)) {
    throw new Error(`CLI reported placeholder version: ${out}`);
  }
});

const expectedSubcommands = [
  "list-audits",
  "list-recipes",
  "audit",
  "sync-configs",
  "bump-deps",
  "upgrade",
  "convert-to-pnpm",
  "svelte-codemods",
  "onboard",
  "init",
  "report",
  // The heaviest dynamic-import commands — exactly the ones whose deep
  // src/ import paths are most likely to break under bundling and slip past
  // vitest (which runs against source). `launch` takes a required <site>
  // positional but cac still short-circuits `launch --help` to exit 0 (unlike
  // `upgrade`, whose <upgrade> arg cac validates first — hence the skip below).
  "self-updating",
  "launch",
  "launch-check",
  "github-signals",
  "db",
  "renovate-dispatch",
  // prospect/pipeline.js's transitive chain (Anthropic SDK, Playwright,
  // libSQL/kysely for the persist path) makes it exactly the kind of deep
  // dynamic-import command this list exists to catch if bundling breaks it.
  "prospect-audit",
  // The three recipe commands this list omitted until #731 — with them absent,
  // pointing match-harness's lazy import() at the wrong module left --help,
  // list-recipes AND this gate green. A weak hold on registration, but a hold.
  "match-harness",
  "health-endpoint",
  "smoke-suite",
  // P1-120: its scanner imports svelte/compiler, a runtime dependency since
  // this command; a bundling slip would show here first.
  "content-check",
];

await check("CLI --help exits 0 and lists all expected commands", () => {
  const out = execFileSync(process.execPath, [distBin, "--help"], { encoding: "utf-8" });
  const missing = expectedSubcommands.filter((cmd) => !out.includes(cmd));
  if (missing.length) throw new Error(`missing commands in help: ${missing.join(", ")}`);
});

// `upgrade` requires a positional <upgrade>, so we skip --help for it (cac
// rejects unknown subcommand parse otherwise); the top-level help already
// asserted it is registered.
for (const cmd of expectedSubcommands.filter((c) => c !== "upgrade")) {
  await check(`CLI '${cmd} --help' exits 0`, () => {
    execFileSync(process.execPath, [distBin, cmd, "--help"], { encoding: "utf-8" });
  });
}

// The recipe block of `requiredExports` is DERIVED from the source barrel, not
// hand-listed (#731). The hand list was maintained beside the thing it checked,
// so a recipe missing from both — healthEndpoint, smokeSuite, matchHarness for
// months — was invisible: a truthful pass about the names it had been told to
// look at. Every runtime export of `src/recipes/index.ts` must reach
// `dist/index.js`; a barrel export that is not meant to be public API belongs
// out of the barrel, not silently dropped between it and the entry point.
//
// Loaded from SOURCE under tsx because tsup emits no dist/recipes/index.js —
// only the entries in tsup.config.ts (sync-configs is the one recipe there) —
// so there is no dist copy of the barrel to ask. `node --import tsx`, not the
// tsx CLI: the CLI opens an IPC pipe that a sandboxed shell refuses.
const recipeBarrel = pathToFileURL(resolve(repoRoot, "src/recipes/index.ts")).href;
function recipeBarrelExports() {
  const out = execFileSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "-e",
      `import(${JSON.stringify(recipeBarrel)}).then((m) => process.stdout.write(JSON.stringify(Object.keys(m))))`,
    ],
    { encoding: "utf-8", cwd: repoRoot, stdio: ["ignore", "pipe", "pipe"] },
  );
  const names = JSON.parse(out);
  if (!Array.isArray(names)) throw new Error(`barrel keys are not an array: ${out}`);
  return names;
}

let recipeExports = [];
await check("src/recipes/index.ts loads and names its exports (the derivation source)", () => {
  recipeExports = recipeBarrelExports();
  // Prove the instrument before trusting it: an empty or garbled list would
  // make the export check below pass vacuously. syncConfigs has been in the
  // barrel since 0.1 — if the loader cannot see it, the loader is what broke.
  if (!recipeExports.includes("syncConfigs")) {
    throw new Error(`barrel derivation produced no syncConfigs: ${JSON.stringify(recipeExports)}`);
  }
});

const requiredExports = [
  // audits
  "runAudits",
  "runAuditsAcross",
  "ALL_AUDIT_NAMES",
  // recipes — every runtime export of the barrel, derived above
  ...recipeExports,
  // inventory
  "localPath",
  "fromJsonFile",
  // reports
  "draftReportForSite",
  "sendApprovedReports",
  "renderReportHtml",
  "findDueReports",
  // bundled assets — present so the asset-resolution regression can be reproduced
  "loadBundledImages",
  "CHECK_CID",
  // header-image plate + headline overlays — each its own dist copy, each its
  // own ENOENT exposure
  "loadPlate",
  "loadHeadline",
  // version helpers — present so consumers can pin to our actual version
  "selfPackageVersion",
  "selfCaretRange",
  // dashboard — the operator gate the cockpit's hook and endpoints call. The page
  // renderers that used to sit here are gone: the pages are the SvelteKit
  // cockpit (cockpit/, #582).
  "verifyBasicAuth",
];

const mod = await import(distUrl);

await check("dist/index.js exposes all required public exports", () => {
  const missing = requiredExports.filter((name) => !(name in mod));
  if (missing.length) throw new Error(`missing exports: ${missing.join(", ")}`);
});

await check("selfPackageVersion via dist returns real version from arbitrary cwd", () => {
  // Subprocess from cwd `/` proves resolution doesn't piggyback on cwd —
  // that's the failure mode the 0.10.0 silent drift shipped under (consumers
  // run from their own project, never our repo root).
  const script = `
    import("${distUrl}").then(m => {
      process.stdout.write(String(m.selfPackageVersion("${distUrl}")));
    }).catch(e => { process.stderr.write(String(e)); process.exit(1); });
  `;
  const out = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: "/",
    encoding: "utf-8",
  });
  if (out !== pkgVersion) throw new Error(`expected '${pkgVersion}', got '${out}'`);
});

// LHCI_VERSION is read from package.json at run time (self-version.ts), and
// lighthouse.ts is not on dist/index.js. Several dist chunks are named
// lighthouse-*, so the check takes the one that exports the constant, and fails
// by name when there is not exactly one.
await check("LHCI_VERSION in dist is the @lhci/cli range in package.json", async () => {
  const dir = resolve(repoRoot, "dist");
  const candidates = readdirSync(dir).filter((f) => /^lighthouse-.*\.js$/.test(f));
  const exporting = [];
  for (const f of candidates) {
    const mod = await import(pathToFileURL(resolve(dir, f)).toString());
    if ("LHCI_VERSION" in mod) exporting.push({ f, mod });
  }
  if (exporting.length !== 1) {
    const found = exporting.map((e) => e.f).join(", ") || "none";
    throw new Error(
      `expected one dist/lighthouse-*.js chunk exporting LHCI_VERSION, found ${exporting.length} (${found}); lighthouse-* chunks: ${candidates.join(", ") || "none"}`,
    );
  }
  const want = JSON.parse(readFileSync(resolve(repoRoot, "package.json"), "utf-8")).devDependencies[
    "@lhci/cli"
  ];
  const got = exporting[0].mod.LHCI_VERSION;
  if (got !== want)
    throw new Error(`LHCI_VERSION in ${exporting[0].f} is '${got}', package.json has '${want}'`);
});

await check("loadBundledImages returns a non-empty buffer without ENOENT", async () => {
  const { check: checkPng } = await mod.loadBundledImages();
  if (!(checkPng.bytes instanceof Uint8Array) || checkPng.bytes.byteLength === 0) {
    throw new Error("check.png loaded but empty");
  }
  if (checkPng.cid !== mod.CHECK_CID) {
    throw new Error(`CID mismatch: ${checkPng.cid}`);
  }
});

// Same ENOENT class as loadBundledImages above, for the header-image plate. The
// plate is a SEPARATE tsup onSuccess copy into its own dist dir, so it can go
// missing independently — and unit tests can't see it, because vitest evaluates
// the source file where import.meta.url already points at src/.
await check("loadPlate returns the plate without ENOENT", async () => {
  const bytes = await mod.loadPlate();
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) {
    throw new Error("plate loaded but empty");
  }
  // PNG magic — proves we read the real asset, not a stray placeholder.
  const png = [0x89, 0x50, 0x4e, 0x47];
  if (!png.every((b, i) => bytes[i] === b)) {
    throw new Error(`plate is not a PNG (first bytes: ${[...bytes.slice(0, 4)].join(",")})`);
  }
});

// Same class again for the headline overlay: a THIRD independent onSuccess
// copy. Without it a missing headline would surface only at send time, as a
// maintenance report going out on a blank plate.
await check("loadHeadline returns the maintenance headline without ENOENT", async () => {
  const bytes = await mod.loadHeadline("Maintenance");
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) {
    throw new Error("headline loaded but empty");
  }
  const png = [0x89, 0x50, 0x4e, 0x47];
  if (!png.every((b, i) => bytes[i] === b)) {
    throw new Error(`headline is not a PNG (first bytes: ${[...bytes.slice(0, 4)].join(",")})`);
  }
});

// The check above is necessary but NOT sufficient: the walk-up loader prefers
// the src/ layout, which exists in this checkout but never ships. So a plate
// that tsup failed to copy still resolves here while breaking every consumer —
// `package.json#files` is ["dist", "README.md"]. Assert the published layout
// directly. (Verified by deleting the dist copy: the loader check still passed,
// this one fails.)
// Every bundled binary asset, asserted against the layout that actually ships.
// The loader checks above cannot do this on their own — they all fall back to
// src/, which exists here and never ships. Each entry is a separate explicit
// copyFile in tsup's onSuccess, so any one can be dropped independently.
const shippedAssets = [
  "dist/reports/header-image/assets/plate-clean.png",
  "dist/reports/header-image/assets/headline-maintenance.png",
  "dist/reports/header-image/assets/headline-testing.png",
  "dist/reports/header-image/assets/headline-announcement.png",
  "dist/reports/header-image/assets/headline-launch.png",
  "dist/reports/maintenance-email/assets/check.png",
];
for (const rel of shippedAssets) {
  await check(`${rel} is present in the PUBLISHED dist/ layout`, () => {
    if (!existsSync(resolve(repoRoot, rel))) {
      throw new Error(
        `${rel} missing — tsup onSuccess did not copy it, so the published package would throw on first use`,
      );
    }
  });
}

// Netlify-handler import resolution. The .mts handlers import deep `../../src/*`
// paths (Netlify bundles them from source at deploy, so they are NOT dist
// consumers and can't be `import()`-ed here). The failure mode this guards is
// the #180 incident: a renamed/moved src export breaks a handler import and
// surfaces only at deploy. We statically resolve each handler's `../../src/...`
// imports — verifying (a) the target file exists and (b) each named import is
// actually exported by it. `pnpm typecheck` (now incl. tsconfig.netlify.json)
// is the primary guard; this re-asserts it in the built-artifact gate so a
// release that skipped typecheck still can't ship a broken handler import.
const fnDir = resolve(repoRoot, "netlify/functions");
const handlerFiles = existsSync(fnDir) ? readdirSync(fnDir).filter((f) => f.endsWith(".mts")) : [];

// Parse `import { a, b } from "../../src/x.js"` and `import x from "..."`
// (default) and `import { a } from "..."` forms; we only care about src paths.
function srcImportsOf(handlerSource) {
  const out = [];
  const re =
    /import\s+(?:([A-Za-z0-9_$]+)\s*,?\s*)?(?:\{([^}]*)\})?\s*from\s*["'](\.\.\/\.\.\/src\/[^"']+)["']/g;
  let m;
  while ((m = re.exec(handlerSource)) !== null) {
    const named = (m[2] ?? "")
      .split(",")
      .map((s) =>
        s
          .trim()
          .split(/\s+as\s+/)[0]
          .trim(),
      )
      .filter(Boolean)
      // `import type { X }` members: tsc checks those; the runtime export check
      // would false-positive on type-only exports, so drop a leading `type `.
      .map((s) => s.replace(/^type\s+/, ""))
      .filter((s) => s.length > 0);
    out.push({ specifier: m[3], named });
  }
  return out;
}

for (const file of handlerFiles) {
  await check(`Netlify handler '${file}' resolves all its src/ imports`, () => {
    const handlerSrc = readFileSync(resolve(fnDir, file), "utf-8");
    const imports = srcImportsOf(handlerSrc);
    if (imports.length === 0) return; // a glue-only handler with no src imports
    for (const imp of imports) {
      // `../../src/x.js` (ESM specifier) → on disk it's `src/x.ts`.
      const rel = imp.specifier.replace(/^\.\.\/\.\.\//, "").replace(/\.js$/, ".ts");
      const target = resolve(repoRoot, rel);
      if (!existsSync(target)) {
        throw new Error(`${file} imports ${imp.specifier} but ${rel} does not exist`);
      }
      const targetSrc = readFileSync(target, "utf-8");
      for (const name of imp.named) {
        // Match `export { name }`, `export const/function/class/type name`, and
        // re-export barrels `export { name } from "..."`. A renamed export trips
        // this exactly like the #180 incident did in CI.
        const exported =
          new RegExp(
            `export\\s+(?:async\\s+)?(?:const|let|var|function|class|type|interface|enum)\\s+${name}\\b`,
          ).test(targetSrc) || new RegExp(`export\\s*\\{[^}]*\\b${name}\\b`).test(targetSrc);
        if (!exported) {
          throw new Error(
            `${file} imports {${name}} from ${imp.specifier} but it is not exported by ${rel}`,
          );
        }
      }
    }
  });
}

// `measureInPage` reaches the page as source text, so the BUILT function has
// to stand alone: a bundler helper esbuild inserts (`__name`, a down-levelled
// `??`) is defined in the module, not in the page, and would throw there while
// every vitest run against src stayed green. Run the dist copy in a real page:
// a cut line must be caught and a short one passed.
await check("smoke/index.js measure() runs in a page as built", async () => {
  const { measure } = await import(pathToFileURL(resolve(repoRoot, "dist/smoke/index.js")).href);
  const { chromium } = await import("@playwright/test");
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 400 } });
    const long = "Cabinetry and millwork for the whole house, from first sketch to final install";
    await page.setContent(
      `<!doctype html><div style="overflow:hidden"><p style="white-space:nowrap">${long}</p></div>`,
    );
    const cut = await measure(page);
    if (cut.cut.length !== 1) throw new Error(`a cut line gave ${JSON.stringify(cut)}`);
    // A short line, and a long one a clip-path inset() leaves nothing of on
    // screen: that runs the inset probe, the built function's largest branch.
    await page.setContent(
      `<!doctype html><p>Short line.</p><div style="overflow:hidden"><div style="width:200px;clip-path:inset(calc(10% - 5px));white-space:nowrap;text-indent:300px">${long}</div></div>`,
    );
    const fine = await measure(page);
    if (fine.cut.length !== 0) throw new Error(`a fine page gave ${JSON.stringify(fine)}`);
  } finally {
    await browser.close();
  }
});

// The command as a site's CI runs it: from dist, against the dirty fixture.
// Vitest runs the scanner from source, so only this proves svelte/compiler
// resolves for the built package and the scan still finds every literal.
await check("CLI content-check runs from dist and finds the dirty fixture's literals", () => {
  const fixture = resolve(repoRoot, "tests/fixtures/content-check/dirty");
  const out = execFileSync(
    process.execPath,
    [distBin, "content-check", "--all", "--cwd", fixture],
    {
      encoding: "utf-8",
      env: { ...process.env, GITHUB_ACTIONS: "" },
    },
  );
  if (!out.includes("content-check: 24 hard-coded literal(s), baseline ignored")) {
    throw new Error(`unexpected output:\n${out}`);
  }
});

// A site runs this command from its own install, which has no devDependencies.
// It is run, not loaded: the rules reach the browser through a lazy import
// that `--help` never touches. Async, so this process can serve the page.
await check("CLI design-rules runs from dist with devDependencies blocked", async () => {
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(
      '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>t</title></head><body><main><h1>t</h1><h4>skip</h4><div id="m">m</div></main>' +
        '<script>document.getElementById("m").animate([{transform:"none"},{transform:"translateX(80px)"}],{duration:800,iterations:Infinity});</script></body></html>',
    );
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${server.address().port}/`;
  try {
    const result = await promisify(execFile)(
      process.execPath,
      ["--import", devDepBlocker, distBin, "design-rules", "--json", url],
      { encoding: "utf-8", timeout: 120_000 },
    ).catch((e) => e);
    let outcomes = [];
    try {
      outcomes = JSON.parse(result.stdout || "[]");
    } catch {
      // Not JSON (UNMEASURED, a crash): the throw below says what came out.
    }
    // Both rules, so each one's in-page sampler and imports run as built.
    const verdicts = outcomes.map((o) => `${o.rule} ${o.status}`).join(", ");
    if (result.code !== 1 || verdicts !== "R2 fail, R9 fail") {
      throw new Error(
        `want exit 1 and R2 and R9 failing, got [${verdicts}] exit ${result.code ?? 0}:\n${result.stdout}${result.stderr}`,
      );
    }
  } finally {
    await new Promise((done) => server.close(done));
  }
});

if (failures.length) {
  process.stderr.write(`\nsmoke-dist: ${failures.length} failure(s)\n`);
  process.exit(1);
}
process.stdout.write(`\nsmoke-dist: ${pkgVersion} OK\n`);
