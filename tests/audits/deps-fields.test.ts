import { describe, it, expect } from "vitest";
import {
  hasDepsCounts,
  depsCountsFromResult,
  formatPresetUnreadLine,
} from "../../src/audits/deps-fields.js";
import { auditFields } from "../../src/fleet/site-fields.js";
import type { AuditResult } from "../../src/types.js";
import type { DepsDriftEntry } from "../../src/audits/deps.js";
import type { OutdatedCounts } from "../../src/audits/deps-outdated.js";

function depsResult(
  entries: DepsDriftEntry[] | undefined,
  outdated: OutdatedCounts | null = null,
): AuditResult {
  return {
    audit: "deps",
    site: "acme",
    status: "pass",
    summary: "ok",
    ...(entries !== undefined ? { details: { entries, outdated } } : {}),
  } as unknown as AuditResult;
}

const entry = (pkg: string, drift: DepsDriftEntry["drift"]): DepsDriftEntry => ({
  pkg,
  baseline: "1.0.0",
  actual: "1.0.0",
  drift,
});

describe("hasDepsCounts", () => {
  it("returns true when details carries an entries array (even if empty)", () => {
    expect(hasDepsCounts(depsResult([]))).toBe(true);
    expect(hasDepsCounts(depsResult([entry("a", "same")]))).toBe(true);
  });

  it("returns false when details is missing", () => {
    expect(hasDepsCounts(depsResult(undefined))).toBe(false);
  });

  it("returns false when the audit name is not deps", () => {
    const bad = { ...depsResult([]), audit: "a11y" } as AuditResult;
    expect(hasDepsCounts(bad)).toBe(false);
  });
});

describe("a night the org preset is unread (#1953)", () => {
  const unread = (behind: string[]) =>
    depsResult([entry("a", "minor")], {
      outdated: behind.length,
      major: behind.length,
      behind,
      held: [],
      presetUnread: true,
    } as never);

  it("keeps a package last night's held list holds held: out of behind and the major count", () => {
    const counts = depsCountsFromResult(unread(["typescript@6", "vite@5"]), ["typescript@6"]);
    expect(counts.behindPackages).toEqual(["vite@5"]);
    expect(counts.heldPackages).toEqual(["typescript@6"]);
    expect(counts.majorOutdated).toBe(1);
  });

  it("carries only what is still behind and what the preset can cap", () => {
    expect(
      depsCountsFromResult(unread(["typescript@6"]), ["typescript@6", "typescript@5"]).heldPackages,
    ).toEqual(["typescript@6"]);
    // The site's own Node version decides @types/node, and it was read.
    const node = depsCountsFromResult(unread(["@types/node@22"]), ["@types/node@22"]);
    expect(node.behindPackages).toEqual(["@types/node@22"]);
    expect(node.heldPackages).toEqual([]);
  });

  it("names every site whose preset was unread on one line, and prints none otherwise", () => {
    const at = (site: string, r = unread(["typescript@6"])) => ({ ...r, site });
    const line = formatPresetUnreadLine([at("beta"), at("acme")])!;
    expect(line).toMatch(/^DEPS_PRESET_UNREAD 2 site\(s\): .*: acme, beta$/);
    expect(line).not.toContain("\n");
    expect(formatPresetUnreadLine([depsResult([entry("a", "minor")])])).toBeNull();
  });

  it("behaves as now with no stored list, or when the preset was read", () => {
    expect(depsCountsFromResult(unread(["typescript@6"]), null).behindPackages).toEqual([
      "typescript@6",
    ]);
    expect(depsCountsFromResult(unread(["typescript@6"]), []).heldPackages).toEqual([]);
    const read = depsResult([entry("a", "minor")], {
      outdated: 1,
      major: 1,
      behind: ["typescript@6"],
      held: [],
    });
    expect(depsCountsFromResult(read, ["typescript@6"]).behindPackages).toEqual(["typescript@6"]);
  });
});

describe("depsCountsFromResult", () => {
  it("counts every entry whose drift is not 'same' as drifted, and surfaces the outdated count", () => {
    // "drifted" = drift !== "same" (incl. "newer", for parity with the CLI summary).
    const r = depsResult(
      [
        entry("a", "same"),
        entry("b", "patch"),
        entry("c", "minor"),
        entry("d", "major"),
        entry("e", "newer"),
      ],
      { outdated: 7, major: 2, behind: ["a@1", "b@2"], held: [] },
    );
    expect(depsCountsFromResult(r)).toEqual({
      drifted: 4,
      majorBehind: 1,
      outdated: 7,
      majorOutdated: 2,
      behindPackages: ["a@1", "b@2"],
      heldPackages: [],
    });
  });

  it("surfaces the registry-major count (how many are a major behind npm latest)", () => {
    // outdated total and major are computed together by the deps-outdated scan;
    // the mapping must carry BOTH through, not just the total.
    expect(
      depsCountsFromResult(
        depsResult([entry("a", "minor")], { outdated: 3, major: 0, behind: [], held: [] }),
      ),
    ).toEqual({
      drifted: 1,
      majorBehind: 0,
      outdated: 3,
      majorOutdated: 0,
      behindPackages: [],
      heldPackages: [],
    });
  });

  it("reports outdated and majorOutdated as null when the outdated signal wasn't determined", () => {
    expect(depsCountsFromResult(depsResult([entry("a", "minor")], null))).toEqual({
      drifted: 1,
      majorBehind: 0,
      outdated: null,
      majorOutdated: null,
      behindPackages: null,
      heldPackages: null,
    });
  });

  it("returns zeros (and null outdated/majorOutdated) for a clean audit", () => {
    expect(depsCountsFromResult(depsResult([]))).toEqual({
      drifted: 0,
      majorBehind: 0,
      outdated: null,
      majorOutdated: null,
      behindPackages: null,
      heldPackages: null,
    });
  });

  it("reads an older result with no held list as none held (P1-98)", () => {
    expect(
      depsCountsFromResult(depsResult([], { outdated: 1, major: 1, behind: ["vite@5"] } as never))
        .heldPackages,
    ).toEqual([]);
  });

  it("a held-only site still writes its held list, beside an empty behind list", () => {
    const counts = depsCountsFromResult(
      depsResult([], { outdated: 1, major: 0, behind: [], held: ["typescript@6"] }),
    );
    const fields = auditFields({ deps: counts }) as Record<string, unknown>;
    expect(fields["Deps Behind Packages"]).toBe("[]");
    expect(JSON.parse(fields["Deps Held Packages"] as string)).toEqual(["typescript@6"]);
  });

  it("throws if given a non-deps AuditResult", () => {
    const bad = { ...depsResult([]), audit: "a11y" } as AuditResult;
    expect(() => depsCountsFromResult(bad)).toThrow(/Expected a 'deps'/);
  });
});
