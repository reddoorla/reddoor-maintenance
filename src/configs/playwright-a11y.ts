import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { defineConfig, devices, type PlaywrightTestConfig } from "@playwright/test";

export type A11yRoute = { path: string; name: string };

/**
 * The route the dev webServer's readiness probe polls, and the reason it is a
 * named export rather than a literal: Playwright treats any status at or above
 * 404 as "not ready", so a site that does not serve THIS fixture never reaches
 * the spec at all — it burns the whole webServer budget and dies with a
 * timeout naming neither the route nor the reason. The central audit fails
 * fast on it (see `DEV_PROBE_ROUTE` handling in src/audits/a11y.ts), and that
 * check and this probe have to be the same string or the guard misses.
 */
export const DEV_PROBE_ROUTE = "/dev/a11y-fixtures";

/**
 * Set on every preview build a gate makes, and only there (#948). The site's
 * `/dev` layout guard reads it at build time as
 * `import.meta.env.VITE_REDDOOR_GATE_FIXTURES`, so the fixtures exist in that
 * bundle and never in a build without it. The a11y audit and this config set it
 * alike: they can build into the same `.svelte-kit/output` at once during a
 * full `reddoor-maint audit`, and two different guards baked into one unhashed
 * file would decide the audit by which build finished last.
 */
export const GATE_FIXTURES_ENV = "VITE_REDDOOR_GATE_FIXTURES";

export const a11yRoutes: A11yRoute[] = [
  { path: DEV_PROBE_ROUTE, name: "a11y fixtures" },
  { path: "/dev/animate-in", name: "animate-in demo" },
];

// Routes smoke-loaded for client-side (hydration) errors only — NOT axe-scanned.
// Catches the class of bug where build + SSR succeed but client hydration throws
// and blanks the page (data-dynamiq 2026-06-09: a Svelte 4->5 `run()` referenced
// a `$state` declared after it → TDZ ReferenceError on hydrate). `/` is the one
// route every site has; real routes carry a11y debt we don't gate on here, so we
// assert only that they don't crash on hydrate.
export const smokeRoutes: A11yRoute[] = [{ path: "/", name: "home" }];

// R1.1 (health-gate): the central `smoke` audit (src/audits/smoke.ts) allocates
// a free port and passes it as REDDOOR_SMOKE_PORT so a zombie vite already
// squatting the default 5173 can't silently hijack the run and green a stale
// build. The per-site R1.1 config template honors it, but sites whose
// playwright.config.ts merely re-exports this shared base (pre-R1.1 adopters
// the smoke-suite recipe flags-but-never-rewrites) would otherwise ignore it —
// so honor it here too and every re-exporter inherits the port binding on its
// next package bump. Unset (local `pnpm test:smoke`) → the fixed 5173.
const smokePort = process.env.REDDOOR_SMOKE_PORT;

/**
 * Allocate a free port SYNCHRONOUSLY, for the local path where nothing handed
 * us one. Same trick as src/util/free-port.ts (bind :0, read the assigned port,
 * release it) — but that is async, and this value is needed at module scope
 * while Playwright is still building the config object.
 *
 * It cannot be an async default export instead: sites consume this base by
 * SPREADING it (`{ ...base, use: { ...base.use } }` — see the smoke-suite
 * recipe template). Spreading a Promise yields none of its properties, so the
 * site would get a silently empty config — the exact false-green this whole
 * change exists to remove. The export must stay a plain object.
 *
 * A subprocess is the cost of that constraint: ~30-50ms, once per Playwright
 * run. On any failure we return null and the caller falls back to 5173, which
 * (with reuseExistingServer now false) degrades to a loud "port already in use"
 * rather than a silent wrong-server run.
 */
function allocateFreePortSync(): string | null {
  try {
    const out = execFileSync(
      process.execPath,
      [
        "-e",
        'const s=require("node:net").createServer();s.on("error",()=>process.exit(1));' +
          's.listen(0,"127.0.0.1",()=>{const p=s.address().port;s.close(()=>process.stdout.write(String(p)))});',
      ],
      { encoding: "utf8", timeout: 5_000, stdio: ["ignore", "pipe", "ignore"] },
    ).trim();
    return /^\d+$/.test(out) ? out : null;
  } catch {
    return null;
  }
}

/**
 * Resolve the port this run binds to, ONCE per run rather than once per
 * evaluation of this file.
 *
 * REDDOOR_SMOKE_PORT (the central audit already allocated one) wins; otherwise
 * this run allocates its own. The old fallback was the fixed 5173 — the same
 * port a dev server sits on, which is what let `reuseExistingServer` silently
 * hijack local runs (#524).
 *
 * The allocation is pinned back into the environment, and that is the whole
 * point. Playwright re-evaluates the config file in EVERY worker process, not
 * just the main one. Allocating per evaluation gave each worker a different
 * port: the main process started the dev server on one, every worker aimed
 * `baseURL` at another, and the run died with ERR_CONNECTION_REFUSED against a
 * handful of ports nothing was ever serving. Workers are forked and inherit
 * this environment, so writing it back makes every later evaluation agree.
 *
 * It broke on the site suites and not on `audit --only a11y`, which writes its
 * own config and never reads this file — so nothing here caught it.
 */
function resolvePort(): string {
  if (smokePort) return smokePort;
  const allocated = allocateFreePortSync() || "5173";
  process.env.REDDOOR_SMOKE_PORT = allocated;
  return allocated;
}

const port = resolvePort();

export type GateServer = "dev" | "preview";

/**
 * Which server this run puts under test, read from the site's own
 * `package.json#reddoor.gateServer`. Unknown values, a missing key, a missing
 * or malformed package.json all read as `"dev"` — this is evaluated in every
 * Playwright worker process at config load, so it must never throw, and the
 * value is interpolated into a shell command, so an unrecognized one must never
 * be forwarded (`"prod"` would run `npm run prod`).
 */
export function readGateServer(root: string): GateServer {
  try {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf-8")) as {
      reddoor?: { gateServer?: unknown };
    };
    const value = pkg?.reddoor?.gateServer;
    return value === "preview" || value === "dev" ? value : "dev";
  } catch {
    return "dev";
  }
}

/**
 * REDDOOR_GATE_SERVER overrides the package.json key, so a one-off CI run can
 * exercise the built bundle without a commit — the same shape as
 * REDDOOR_SMOKE_PORT above. `process.cwd()` is the site root: Playwright is
 * invoked from there both by `pnpm test:smoke` and by the central smoke audit.
 */
function resolveGateServer(): GateServer {
  const fromEnv = process.env.REDDOOR_GATE_SERVER;
  if (fromEnv === "preview" || fromEnv === "dev") return fromEnv;
  return readGateServer(process.cwd());
}

/**
 * Whether the site's installed vite keeps the per-project command lock (#2312).
 *
 * vite 8.4.0 refuses a second `vite dev`, or a second `vite preview`, for the
 * same root, command, config file and mode: "Found another Vite dev process
 * for this project ... Pass --bypass-lock". Port is not part of the match, so
 * the gate's server below died whenever a developer already had `pnpm dev`
 * open for the site. vite 8.3.x rejects `--bypass-lock` as an unknown option
 * (`CACError: Unknown option --bypassLock`), so the flag follows the version
 * the site actually has installed, never a guess.
 *
 * vite 8.4 locks `build` too (`dist/node/cli.js`), and the preview command's
 * `npm run build` gets no flag: a site's build script can chain other
 * commands, so appending one there is not safe. Two gate builds of one
 * checkout at once (a local all-audits run on a preview site) still collide.
 *
 * Looked up the way `npm run vite:dev` finds the binary: `node_modules` in
 * the site root, then in each parent, nearest first (pnpm's symlink and npm's
 * hoisting alike). Not `require.resolve`, which falls back to NODE_PATH, and
 * pnpm's bin shims point NODE_PATH at whatever tree launched Playwright, so a
 * site without vite read maintenance's own. Evaluated at config load in every
 * Playwright worker, so it never throws: no vite, or a version it cannot
 * read, is `false`, which leaves the command exactly as it was before 8.4.
 */
export function viteHasCommandLock(root: string): boolean {
  let dir = resolve(root);
  for (;;) {
    let version: unknown;
    try {
      ({ version } = JSON.parse(
        readFileSync(join(dir, "node_modules", "vite", "package.json"), "utf-8"),
      ) as { version?: unknown });
    } catch {
      version = undefined;
    }
    if (version !== undefined) {
      const match = typeof version === "string" ? /^(\d+)\.(\d+)\./.exec(version) : null;
      if (!match) return false;
      const major = Number(match[1]);
      const minor = Number(match[2]);
      return major > 8 || (major === 8 && minor >= 4);
    }
    const parent = dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

const gateServer = resolveGateServer();
const previewing = gateServer === "preview";
const lockBypass = viteHasCommandLock(process.cwd()) ? " --bypass-lock" : "";

// NOTE: default export only — sites consume this as `import base from
// "@reddoorla/maintenance/configs/playwright-a11y"` (or re-export the default).
// The old `playwrightA11yConfig` named alias had zero importers and was removed.
const playwrightA11yConfig: PlaywrightTestConfig = defineConfig({
  testDir: "tests",
  testMatch: /.*\.spec\.ts$/,
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  reporter: process.env.CI ? "github" : "list",
  use: {
    baseURL: `http://localhost:${port}`,
    trace: "on-first-retry",
    // Emulate reduced motion fleet-wide: scrollIntoView lands instantly rather
    // than animating, so Playwright's actionability checks don't flake under
    // parallel load, and view transitions fall back to instant. Pairs with the
    // prefers-reduced-motion gate on scroll-behavior in every site's app.css.
    //
    // It MUST sit under `contextOptions` — `reducedMotion` is a
    // BrowserContextOptions member, not a top-level test option. reddoor-starter
    // carried it at the top level of `use` from 2026-06 until 2026-09-01, where
    // Playwright silently ignored it (unknown keys are dropped at runtime) and
    // `pnpm check` never flagged it because svelte-check does not typecheck
    // playwright.config.ts. The emulation was inert that whole time.
    contextOptions: { reducedMotion: "reduce" as const },
  },
  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"] },
    },
  ],
  webServer: {
    // Portable across pnpm and npm sites — pnpm respects `npm run` too.
    //
    // `--port ... --strictPort` in BOTH cases. It used to be applied only when
    // REDDOOR_SMOKE_PORT allocated one, on the reasoning that we should "fail
    // loudly rather than let vite drift to a free port the baseURL doesn't
    // point at" — but that argument covers the unset case just as well. 5173 is
    // equally a fixed port that `baseURL` and the readiness probe below are
    // pinned to, and vite left to itself drifts off it whenever something else
    // holds it.
    //
    // The symptom that exposed this: a non-vite process on 5173 sends vite to
    // 5174 while the probe keeps polling 5173, so the run dies on
    // "Timed out waiting 120000ms from config.webServer" — 120 seconds of
    // nothing, naming neither the port nor the squatter. With --strictPort it
    // is an immediate "Port 5173 is already in use".
    //
    // --strictPort now only bites if the allocated port is taken in the window
    // between releasing and binding it, which is exactly the case worth failing
    // on.
    //
    // gateServer (#700): `preview` builds the site and serves the real bundle
    // instead. The probe URL moves with it, and that move is the whole trap
    // this had to avoid — `/dev/a11y-fixtures` is a dev fixture route with no
    // guarantee of surviving a production build, so a flip that kept probing it
    // would hang for the full webServer timeout on every opted-in site and
    // report it as the site's failure. `/` is the one route every site serves.
    command: previewing
      ? `npm run build && npm run preview -- --port ${port} --strictPort${lockBypass}`
      : `npm run vite:dev -- --port ${port} --strictPort${lockBypass}`,
    url: previewing ? `http://localhost:${port}/` : `http://localhost:${port}${DEV_PROBE_ROUTE}`,
    // NEVER reuse (#524). This used to be `!process.env.CI`, so local runs
    // reused whatever answered the probe URL. The probe only asks "does this
    // respond?" — never "is this serving the code I am about to test?" — so a
    // dev server left open, or one whose tree changed under it after a
    // checkout, silently became the system under test. That fails in both
    // directions: a false red blamed on the code (beachfront 2026-08-12, where
    // it was investigated as a macOS-vs-Linux difference and written up as one
    // before being caught), and a false green where a passing suite ran against
    // an old build. CI already had it false, and that asymmetry is precisely
    // what made the failure read as a platform bug.
    //
    // The cost is a fresh vite boot per run (~10-20s against a ~2min suite).
    // Because the port above is allocated rather than fixed, and the command
    // passes `--bypass-lock` to a vite that has the 8.4 command lock (#2312,
    // `viteHasCommandLock` above), your own dev server keeps running untouched.
    reuseExistingServer: false,
    // A vite boot is ~10-20s, so 120s covered it with room. A production build
    // with prerendering is minutes, and the budget has to cover build + serve
    // or the run dies on "Timed out waiting ... from config.webServer" while
    // the build was still working.
    timeout: previewing ? 5 * 60_000 : 120_000,
    ...(previewing ? { env: { [GATE_FIXTURES_ENV]: "1" } } : {}),
  },
});

export default playwrightA11yConfig;
