import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** The cockpit build's own sources, relative to the repo root: every file under the directories,
 *  and the single files (a kit or adapter bump, or a tsconfig change, rebuilds too). */
const SOURCE_DIRS = ["cockpit/src", "src"];
const SOURCE_FILES = [
  "vite.cockpit.config.ts",
  "package.json",
  "pnpm-lock.yaml",
  "cockpit/tsconfig.json",
];
const ENTRY = "cockpit/.svelte-kit/output/server/index.js";
const LOCK = "cockpit/.svelte-kit/tests-build.lock";

/** The newest change to anything the cockpit build reads. A directory's own time counts too:
 *  deleting or renaming a file changes no remaining file's time, only its directory's (#1744). */
export function newestSource(root: string): number {
  let newest = 0;
  const see = (p: string) => {
    newest = Math.max(newest, statSync(p).mtimeMs);
  };
  const walk = (d: string) => {
    see(d);
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else see(p);
    }
  };
  for (const d of SOURCE_DIRS) walk(join(root, d));
  for (const f of SOURCE_FILES) see(join(root, f));
  return newest;
}

/** Whether the build on disk is as new as its sources. */
export function buildIsFresh(root: string): boolean {
  const entry = statSync(join(root, ENTRY), { throwIfNoEntry: false });
  return entry !== undefined && entry.mtimeMs >= newestSource(root);
}

const pause = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
};

/** Builds the cockpit when its build is missing or older than its sources, one test run at a time.
 *  Two runs that built in one checkout at once took the whole test file down: the second met Vite's
 *  "Found another Vite build process", or read the first's half-written output and found no
 *  manifest (#2129). The second now waits, then finds a fresh build. A lock whose holder is gone
 *  is taken over. */
export function ensureBuilt(root: string, build: () => void, waitMs = 240_000): void {
  const lock = join(root, LOCK);
  mkdirSync(dirname(lock), { recursive: true });
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      writeFileSync(lock, String(process.pid), { flag: "wx" });
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
    let holder: number;
    try {
      holder = Number(readFileSync(lock, "utf8") || NaN);
    } catch {
      continue; // released between the two calls
    }
    // An empty lock is one being written: its holder is not known yet, so wait.
    if (Number.isFinite(holder) && !alive(holder)) {
      rmSync(lock, { force: true });
      continue;
    }
    if (Date.now() > deadline)
      throw new Error(`another run (pid ${holder}) has held ${lock} for ${waitMs} ms`);
    pause(200);
  }
  try {
    if (!buildIsFresh(root)) build();
  } finally {
    rmSync(lock, { force: true });
  }
}
