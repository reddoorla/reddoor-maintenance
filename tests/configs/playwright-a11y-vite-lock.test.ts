import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { randomInt } from "node:crypto";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createRequire } from "node:module";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * #2312. vite 8.4.0 keeps a per-project command lock: a second `vite dev` (or
 * `vite preview`) for the same root, command, config file and mode exits at
 * once with "Found another Vite dev process for this project ... Pass
 * --bypass-lock". Port is not part of the match, so the gate's own server dies
 * whenever a developer already has `pnpm dev` open for the site. vite 8.3.x
 * rejects `--bypass-lock` as an unknown option, so the flag must follow the
 * site's installed vite, never be passed blind.
 */

type Server = { command: string; url: string };

const roots: string[] = [];
const children: ChildProcess[] = [];

afterEach(async () => {
  // vite closes asynchronously on SIGTERM, so wait for each group to exit
  // before removing the root it may still be writing into.
  await Promise.all(
    children.splice(0).map(async (c) => {
      if (!c.pid || c.exitCode !== null || c.signalCode !== null) return;
      const exited = new Promise((done) => c.once("exit", done));
      try {
        process.kill(-c.pid, "SIGTERM");
      } catch {
        return; // already gone
      }
      await Promise.race([exited, new Promise((done) => setTimeout(done, 5_000))]);
    }),
  );
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.resetModules();
});

/** A site root whose node_modules/vite claims `version`, or has no vite at all. */
function siteWithVite(version: string | null): string {
  const root = mkdtempSync(join(tmpdir(), "vite-lock-"));
  roots.push(root);
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({ name: "fixture-site", private: true }),
  );
  if (version !== null) {
    mkdirSync(join(root, "node_modules", "vite"), { recursive: true });
    writeFileSync(
      join(root, "node_modules", "vite", "package.json"),
      JSON.stringify({ name: "vite", version }),
    );
  }
  return root;
}

/** Load the shared config the way Playwright does, from inside `root`. */
async function loadConfigIn(root: string, gateServer?: "dev" | "preview", port = "41234") {
  vi.resetModules();
  vi.spyOn(process, "cwd").mockReturnValue(root);
  vi.stubEnv("REDDOOR_SMOKE_PORT", port);
  // An outer REDDOOR_GATE_SERVER=preview must not turn the dev cases into preview.
  vi.stubEnv("REDDOOR_GATE_SERVER", gateServer ?? "");
  return await import("../../src/configs/playwright-a11y.js");
}

describe("configs/playwright-a11y — vite 8.4 command lock (#2312)", () => {
  it("passes --bypass-lock to the dev server when the site's vite is 8.4", async () => {
    const mod = await loadConfigIn(siteWithVite("8.4.0"));
    expect((mod.default.webServer as Server).command).toBe(
      "npm run vite:dev -- --port 41234 --strictPort --bypass-lock",
    );
  });

  it("passes --bypass-lock to the preview server when the site's vite is 8.4", async () => {
    const mod = await loadConfigIn(siteWithVite("8.4.0"), "preview");
    expect((mod.default.webServer as Server).command).toBe(
      "npm run build && npm run preview -- --port 41234 --strictPort --bypass-lock",
    );
  });

  it("never passes --bypass-lock to vite 8.3, which rejects it as an unknown option", async () => {
    const dev = await loadConfigIn(siteWithVite("8.3.8"));
    expect((dev.default.webServer as Server).command).toBe(
      "npm run vite:dev -- --port 41234 --strictPort",
    );
    const preview = await loadConfigIn(siteWithVite("8.3.8"), "preview");
    expect((preview.default.webServer as Server).command).toBe(
      "npm run build && npm run preview -- --port 41234 --strictPort",
    );
  });

  describe("viteHasCommandLock", () => {
    it.each([
      ["8.4.0", true],
      ["8.4.0-beta.1", true],
      ["8.12.3", true],
      ["9.0.0", true],
      ["8.3.8", false],
      ["8.3.99", false],
      ["7.9.0", false],
      ["not-a-version", false],
    ])("vite %s → %s", async (version, expected) => {
      const { viteHasCommandLock } = await loadConfigIn(process.cwd());
      expect(viteHasCommandLock(siteWithVite(version))).toBe(expected);
    });

    it("finds a vite hoisted into a parent's node_modules, nearest first", async () => {
      const { viteHasCommandLock } = await loadConfigIn(process.cwd());
      const parent = siteWithVite("8.4.0");
      const child = join(parent, "packages", "site");
      mkdirSync(child, { recursive: true });
      expect(viteHasCommandLock(child)).toBe(true);
      // The nearer install wins, as it does for `npm run`'s PATH.
      mkdirSync(join(child, "node_modules", "vite"), { recursive: true });
      writeFileSync(
        join(child, "node_modules", "vite", "package.json"),
        JSON.stringify({ name: "vite", version: "8.3.8" }),
      );
      expect(viteHasCommandLock(child)).toBe(false);
    });

    it("reads false, without throwing, when the site has no vite installed", async () => {
      // Run under vitest, NODE_PATH points into maintenance's own node_modules,
      // where vite is 8.4: a lookup that consulted it would answer true here.
      // Evaluated at config load in every Playwright worker: it must never throw.
      const { viteHasCommandLock } = await loadConfigIn(process.cwd());
      expect(viteHasCommandLock(siteWithVite(null))).toBe(false);
      expect(viteHasCommandLock(join(tmpdir(), "no-such-dir-vite-lock"))).toBe(false);
    });
  });
});

// ---------------------------------------------------------------------------
// The real thing: maintenance's own vite (8.4 or later) behind a developer's
// running `vite dev`. The negative control is the same command without the
// flag, which must die on the lock; if it does not, this test proves nothing.
// ---------------------------------------------------------------------------

const require_ = createRequire(import.meta.url);
const viteDir = dirname(require_.resolve("vite/package.json"));
const viteBin = join(viteDir, "bin", "vite.js");

/** A free port below the range the system hands out (32768 up on Linux, 49152 up on macOS), so no
 *  other test's `listen(0)` or outgoing connection can take it before vite binds it (#2520). */
async function freePort(): Promise<number> {
  for (let tries = 0; tries < 50; tries++) {
    const port = randomInt(20_000, 30_000);
    const free = await new Promise<boolean>((done) => {
      const s = createServer();
      s.once("error", () => done(false));
      s.listen(port, "localhost", () => s.close(() => done(true)));
    });
    if (free) return port;
  }
  throw new Error("no free port in 20000 to 29999 after 50 tries");
}

/** A minimal real vite project, using maintenance's own vite. */
function realSite(): string {
  const root = mkdtempSync(join(tmpdir(), "vite-lock-real-"));
  roots.push(root);
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({
      name: "fixture-site",
      private: true,
      scripts: { "vite:dev": `node ${JSON.stringify(viteBin)} dev` },
    }),
  );
  writeFileSync(join(root, "index.html"), "<!doctype html><title>fixture</title><p>ok</p>");
  mkdirSync(join(root, "node_modules"), { recursive: true });
  symlinkSync(resolve(viteDir), join(root, "node_modules", "vite"), "dir");
  return root;
}

function start(command: string, cwd: string): { child: ChildProcess; output: () => string } {
  let out = "";
  // Vite colours the port inside its URL when CI is set, which would split the text upOrExited reads.
  const env = { ...process.env, NO_COLOR: "1", FORCE_COLOR: undefined };
  const child = spawn(command, { cwd, env, shell: true, detached: true, stdio: "pipe" });
  child.stdout?.on("data", (d) => (out += String(d)));
  child.stderr?.on("data", (d) => (out += String(d)));
  children.push(child);
  return { child, output: () => out };
}

/** Up once this server has printed its own URL and answers 200 there, or its exit, whichever comes
 *  first. An answer alone is not enough: another process on the port gives one too, and the negative
 *  control then read "up" from a server vite never started (#2520). */
async function upOrExited(
  port: number,
  { child, output }: ReturnType<typeof start>,
  ms: number,
): Promise<"up" | "exited" | "timeout"> {
  const url = `http://localhost:${port}/`;
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) return "exited";
    if (output().includes(url) && (await fetch(url).catch(() => null))?.status === 200) return "up";
    await new Promise((r) => setTimeout(r, 200));
  }
  return child.exitCode !== null ? "exited" : "timeout";
}

describe("configs/playwright-a11y — the gate's dev server beside a running `vite dev` (real vite)", () => {
  it(
    "comes up with the config's command, and dies on the lock without --bypass-lock",
    { timeout: 90_000 },
    async () => {
      const root = realSite();

      // The developer's own `pnpm dev`, already running.
      const devPort = await freePort();
      const mine = start(
        `node ${JSON.stringify(viteBin)} dev --port ${devPort} --strictPort`,
        root,
      );
      expect(await upOrExited(devPort, mine, 30_000)).toBe("up");

      const gatePort = await freePort();
      const mod = await loadConfigIn(root, undefined, String(gatePort));
      const { command } = mod.default.webServer as Server;
      expect(mod.viteHasCommandLock(root)).toBe(true);

      // Negative control: the pre-#2312 command dies on the lock.
      const unlocked = command.replace(" --bypass-lock", "");
      expect(unlocked).not.toContain("--bypass-lock");
      const blocked = start(unlocked, root);
      expect(await upOrExited(gatePort, blocked, 30_000)).toBe("exited");
      expect(blocked.output()).toContain("Pass --bypass-lock");

      // The config's own command comes up beside the developer's server.
      const gate = start(command, root);
      expect(await upOrExited(gatePort, gate, 30_000)).toBe("up");
      // ...and the developer's server is still the one it was.
      expect(mine.child.exitCode).toBeNull();
      expect((await fetch(`http://localhost:${devPort}/`)).status).toBe(200);
    },
  );
});
