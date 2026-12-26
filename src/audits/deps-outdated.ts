import { join } from "node:path";
import type { SpawnFn } from "./util/spawn.js";
import { pathExists } from "../util/fs.js";
import { NO_HOLDS, holdReason, majorOf, type HoldRules } from "./deps-held.js";

/** Real installed-version drift, distinct from the declared-range "drift" the
 *  deps audit computes against the baseline: how many dependencies are behind
 *  the registry's latest, per the committed lockfile. */
export type OutdatedCounts = {
  outdated: number;
  major: number;
  /** P1-78a: the packages counted in `major`, each as `name@installed-major`
   *  (the major the site has now), sorted. fleet_daily ages each one. */
  behind: string[];
  /** P1-98: packages a major behind that the fleet holds on purpose (a preset
   *  `allowedVersions` cap, or `@types/node` at the runtime major), same
   *  `name@installed-major` form, sorted. Recorded, never counted in `major`. */
  held: string[];
  /** Set only when the org preset was unread for a site that extends it (#1953): the
   *  capped packages above count as behind for want of it, and the writer may carry last
   *  night's held list over them. */
  presetUnread?: true;
};

/**
 * Count outdated dependencies for a site, using its committed lockfile as the
 * source of truth for "what's installed/deployed". Returns `null` (skip — the
 * caller degrades gracefully) when it can't determine this:
 *  - no `pnpm-lock.yaml` (not a pnpm site, or never installed)
 *  - the lockfile is stale vs package.json (`--frozen-lockfile` install fails)
 *  - `pnpm outdated` output isn't parseable
 *
 * `pnpm outdated` exits non-zero precisely WHEN there are outdated packages, so
 * its exit code is ignored and only its JSON is parsed. `--frozen-lockfile`
 * never mutates the lockfile, so this stays read-only with respect to the repo.
 */
export async function scanOutdated(
  sitePath: string,
  spawn: SpawnFn,
  holds: HoldRules = NO_HOLDS,
): Promise<OutdatedCounts | null> {
  if (!(await pathExists(join(sitePath, "pnpm-lock.yaml")))) return null;

  // Everything below is best-effort: a thrown spawn (timeout, `pnpm` not on
  // PATH, spawn error) must degrade to a skip (null), NOT bubble up and flip the
  // whole deps audit to a hard fail — the declared-range drift is independent of
  // pnpm and must still report. (Mirrors securityAudit's try/catch.)
  try {
    // Materialize node_modules from the lockfile, but only when it's missing —
    // an already-installed checkout skips the cold install. `--frozen-lockfile`
    // never rewrites the lockfile (read-only wrt the repo) and fails fast on a
    // lockfile out of sync with package.json → skip.
    if (!(await pathExists(join(sitePath, "node_modules")))) {
      const install = await spawn("pnpm", ["install", "--frozen-lockfile"], {
        cwd: sitePath,
        timeoutMs: 180_000,
      });
      if (install.code !== 0) return null;
    }

    // `pnpm outdated` exits non-zero precisely WHEN there are outdated packages,
    // so its exit code is ignored and only its JSON is parsed.
    const res = await spawn("pnpm", ["outdated", "--json"], {
      cwd: sitePath,
      timeoutMs: 60_000,
    });
    const parsed = JSON.parse(res.stdout || "{}") as Record<
      string,
      { current?: string; latest?: string }
    >;
    const entries = Object.entries(parsed);
    const behind: string[] = [];
    const held: string[] = [];
    for (const [name, e] of entries) {
      if (!e.current || !e.latest || majorOf(e.latest) <= majorOf(e.current)) continue;
      const key = `${name}@${majorOf(e.current)}`;
      const why = await holdReason(name, e.current, e.latest, holds, sitePath, spawn);
      (why === null ? behind : held).push(key);
    }
    behind.sort();
    held.sort();
    return {
      outdated: entries.length,
      major: behind.length,
      behind,
      held,
      ...(holds.presetUnread ? { presetUnread: true as const } : {}),
    };
  } catch {
    return null;
  }
}
