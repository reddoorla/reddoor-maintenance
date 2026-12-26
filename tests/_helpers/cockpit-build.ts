import {
  linkSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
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
/** Both, because a build writes the manifest seconds after the entry: one killed in between has a
 *  new entry and no manifest, and is not a build. */
const BUILT = ["index.js", "manifest.js"].map((f) => `cockpit/.svelte-kit/output/server/${f}`);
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

/** Whether the build on disk is whole and as new as its sources. */
export function buildIsFresh(root: string): boolean {
  const newest = newestSource(root);
  return BUILT.every((f) => {
    const built = statSync(join(root, f), { throwIfNoEntry: false });
    return built !== undefined && built.mtimeMs >= newest;
  });
}

const pause = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

const alive = (pid: number): boolean => {
  if (!Number.isInteger(pid) || pid <= 0) return false; // not a lock this file wrote
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
};

const holderOf = (lock: string): number | null => {
  try {
    return Number(readFileSync(lock, "utf8") || NaN);
  } catch {
    return null; // no lock
  }
};

/** Takes the lock whole: written aside with this pid, then linked into place, so no other run ever
 *  reads one that is empty. */
const take = (lock: string): boolean => {
  const mine = `${lock}.${process.pid}`;
  writeFileSync(mine, String(process.pid));
  try {
    linkSync(mine, lock);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    return false;
  } finally {
    rmSync(mine, { force: true });
  }
};

/** Clears a dead run's lock. Several runs may see it at once, and one of them may have taken the lock
 *  anew since: the rename moves whichever lock is there, so a live one is put back. */
const clearDead = (lock: string): void => {
  const aside = `${lock}.${process.pid}.dead`;
  try {
    renameSync(lock, aside);
  } catch {
    return; // another run cleared it
  }
  const holder = holderOf(aside);
  if (holder !== null && alive(holder)) {
    try {
      linkSync(aside, lock);
    } catch {
      // A third run took it in between.
    }
  }
  rmSync(aside, { force: true });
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
  while (!take(lock)) {
    const holder = holderOf(lock);
    if (holder === null) continue; // released between the two calls
    if (!alive(holder)) {
      clearDead(lock);
      continue;
    }
    if (Date.now() > deadline)
      throw new Error(
        `another run (pid ${holder}) has held ${lock} for ${waitMs} ms; if that is no test run, delete the file`,
      );
    pause(200);
  }
  try {
    if (!buildIsFresh(root)) build();
  } finally {
    if (holderOf(lock) === process.pid) rmSync(lock, { force: true });
  }
}
