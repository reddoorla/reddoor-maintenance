import { mkdirSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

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
const LOCK = "cockpit/.svelte-kit/tests-build.lock.db";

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

const SQLITE_BUSY = 5;

/** Builds the cockpit when its build is missing or older than its sources, one test run at a time.
 *  Two runs that built in one checkout at once took the whole test file down: the second met Vite's
 *  "Found another Vite build process", or read the first's half-written output and found no
 *  manifest (#2129). The second now waits, then finds a fresh build. The lock is a SQLite one, which
 *  the system lets go of when its process ends however it ends: a file that names its holder can be
 *  left behind, and several runs that clear it at once can each believe they hold it. */
export function ensureBuilt(root: string, build: () => void, waitMs = 240_000): void {
  const file = join(root, LOCK);
  mkdirSync(dirname(file), { recursive: true });
  const lock = new DatabaseSync(file, { timeout: waitMs });
  try {
    try {
      lock.exec("BEGIN EXCLUSIVE");
    } catch (err) {
      if ((err as { errcode?: number }).errcode !== SQLITE_BUSY) throw err; // a damaged lock file
      throw new Error(`another run has been building the cockpit for ${waitMs} ms (${file})`, {
        cause: err,
      });
    }
    if (!buildIsFresh(root)) build();
  } finally {
    lock.close();
  }
}
