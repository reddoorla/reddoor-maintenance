import type { AuditResult } from "../types.js";
import type { DepsDetails, DepsDriftEntry } from "./deps.js";
import { HELD_CAP_PACKAGES } from "./deps-held.js";

/** True when a deps AuditResult carries the structured details (an entries
 *  array, per {@link DepsDetails}). */
export function hasDepsCounts(result: AuditResult): boolean {
  if (result.audit !== "deps") return false;
  const d = result.details as Partial<DepsDetails> | undefined;
  return Array.isArray(d?.entries);
}

/** The packages last night's held list keeps held on a night the org preset is unread: the
 *  ones the audit counts behind that the stored list holds and the preset can cap (#1953).
 *  `@types/node` is held by the site's own Node version, which that night still read, so it
 *  is never carried. Empty unless the scan says the preset was unread and a list is stored,
 *  so a read night is written as it is. */
function carriedHeld(result: AuditResult, storedHeld: readonly string[] | null): string[] {
  const outdated = ((result.details ?? {}) as Partial<DepsDetails>).outdated;
  if (!outdated || outdated.presetUnread !== true || !storedHeld) return [];
  return (outdated.behind ?? [])
    .filter((k) => storedHeld.includes(k) && HELD_CAP_PACKAGES.includes(k.replace(/@[^@]*$/, "")))
    .sort();
}

/** One line naming the sites whose org preset was unread this run, for the workflow to
 *  promote; null when none was. One line however many sites: GitHub shows about ten
 *  warnings a step (#1953). */
export function formatPresetUnreadLine(results: readonly AuditResult[]): string | null {
  const sites = results
    .filter(
      (r) =>
        r.audit === "deps" &&
        ((r.details ?? {}) as Partial<DepsDetails>).outdated?.presetUnread === true,
    )
    .map((r) => r.site)
    .sort();
  if (sites.length === 0) return null;
  return `DEPS_PRESET_UNREAD ${sites.length} site(s): a package the preset caps stays held where the last held list has it, and counts as behind elsewhere: ${sites.join(", ")}`;
}

/** The deps counts the write stores. `storedHeld` is the site's last held list, carried over
 *  the packages a night with an unread preset would otherwise count behind (#1953). */
export function depsCountsFromResult(
  result: AuditResult,
  storedHeld: readonly string[] | null = null,
): {
  drifted: number;
  majorBehind: number;
  outdated: number | null;
  majorOutdated: number | null;
  behindPackages: string[] | null;
  heldPackages: string[] | null;
} {
  if (result.audit !== "deps") {
    throw new Error(`Expected a 'deps' AuditResult, got '${result.audit}'`);
  }
  const details = (result.details ?? {}) as Partial<DepsDetails>;
  const entries = (details.entries ?? []) as DepsDriftEntry[];
  // "drifted" = drift !== "same", which intentionally includes "newer" (ahead of
  // baseline) — parity with the deps audit summary text.
  const drifted = entries.filter((e) => e.drift !== "same").length;
  const majorBehind = entries.filter((e) => e.drift === "major").length;
  // The real installed-version drift, distinct from declared-range drift. Null
  // when the audit couldn't determine it (no/stale lockfile) — kept null (not 0)
  // so the dashboard shows "—" rather than a misleading "clean".
  const outdated = details.outdated?.outdated ?? null;
  // How many of those outdated installs are a *major* behind the registry's
  // latest — surfaced separately from the total so the cockpit can show
  // "N major" available, distinct from the baseline-drift "major" count. Shares
  // the outdated signal's null-when-undetermined semantics. A held package is not
  // in this count, so a carried one comes out of it.
  const carried = carriedHeld(result, storedHeld);
  const majorRaw = details.outdated?.major ?? null;
  const majorOutdated = majorRaw === null ? null : majorRaw - carried.length;
  // P1-78a: the packages a major behind, by name. Null with the counts, so a night
  // `pnpm outdated` could not run never clobbers the stored list.
  const behindRaw = details.outdated ? (details.outdated.behind ?? null) : null;
  const behindPackages = behindRaw === null ? null : behindRaw.filter((k) => !carried.includes(k));
  // P1-98: the packages held on purpose, under the same null guard. An older
  // result with no `held` reads as none held.
  const heldPackages = details.outdated ? [...(details.outdated.held ?? []), ...carried] : null;
  return { drifted, majorBehind, outdated, majorOutdated, behindPackages, heldPackages };
}
